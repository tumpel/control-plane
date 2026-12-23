import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CloseCode, TenantApiProtocol } from "@tumpel/schemas";
import { createTestHarness, unstable_readConfig } from "wrangler";
import { type Channel, dial, type HostMessage } from "../../control-plane-test/test/channel.ts";
import { CLAUDE_CODE_VERSION } from "../src/harness-catalog.ts";
import { keyStoreOf } from "../src/key-store.ts";
import { personaFileKey } from "../src/persona-files.ts";
import { CURRENT_RELEASE_KEY, RELEASE_CACHE_MS } from "../src/releases.ts";
import { emptySessionDetails, emptyTurnDetails } from "../src/tenant-records.ts";
import { mintTurnToken, TURN_TOKEN_SIGNING_PURPOSE } from "../src/turn-token.ts";
import { localRelease } from "./release.ts";

type LocalEnv = {
  DB: { prepare(query: string): { run(): Promise<unknown> } };
  TENANT: {
    getByName(name: string): {
      handle(request: object): Promise<object>;
      failNext(failure: "Depth" | "Read" | "Lookup", failures?: number): Promise<void>;
      resetOn(reset: { messageType: HostMessage["type"]; when: "Before" | "After" }): Promise<void>;
      hold(step: "Lookup" | "Fleet" | "Wake"): Promise<void>;
      reached(): Promise<void>;
      release(): Promise<void>;
      reset(): Promise<void>;
      pass(ms: number): Promise<number>;
      ring(): Promise<void>;
    };
  };
  HOST: { getByName(name: string): { untilClosed(): Promise<void> } };
  RELEASES: { put(key: string, value: Uint8Array): Promise<unknown> };
  STORE: { put(key: string, value: string): Promise<unknown> };
};

type Turn = {
  state: string;
  reason?: string;
  detail?: string;
  lineCount: number;
  boxMemory?: { reservedMib: number; usedMib?: number };
};

type Session = { sessionId: string; state: string; boxMemoryMib: number };

type Created = { kind: string; subscription?: { subscriptionId: string } };

const RESULT = JSON.stringify({ type: "result", subtype: "success", is_error: false });
const QUEUED = 16;
const LINES = 20;
const SOFT_WRITES = 2;
const MINUTE = 60_000;
const SECRETS_KEK = randomBytes(32).toString("base64");
const root = fileURLToPath(new URL("..", import.meta.url));
const config = unstable_readConfig({ config: `${root}/wrangler.jsonc` });
const harness = createTestHarness({
  root,
  workers: [
    {
      config: {
        ...config,
        main: "local/call-depth-worker.ts",
        triggers: { crons: [] },
      },
      vars: {
        DASHBOARD_ORIGIN: "http://dashboard.localhost",
      },
      secrets: {
        R2_ACCOUNT_ID: "account",
        R2_ACCESS_KEY_ID: "key",
        R2_SECRET_ACCESS_KEY: "secret",
        RELEASES_ACCESS_KEY_ID: "key",
        RELEASES_SECRET_ACCESS_KEY: "secret",
        SECRETS_KEK,
      },
    },
  ],
});
const worker = harness.getWorker();
const keys = generateKeyPairSync("ed25519");
const publicKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
let env: LocalEnv;
let origin: string;

const SESSION_DETAILS = {
  ...emptySessionDetails,
  endpoint: "http://api.localhost",
  modelSource: "Call",
  boxRetention: "Off",
};
const TURN_DETAILS = { ...emptyTurnDetails, model: "model", modelSource: "Call" };

const openTenant = async (tenantId: string, hostIds: string[]) => {
  const tenant = () => env.TENANT.getByName(tenantId);

  const call = async (operation: string, input: object): Promise<object> => {
    const answer = await tenant().handle({
      tenantApiVersion: TenantApiProtocol.Version,
      operation,
      input: { tenantId, ...input },
    });
    assert.ok("result" in answer, JSON.stringify(answer));
    return answer.result as object;
  };

  const store = async (statement: string): Promise<unknown[]> =>
    (await (await worker.getDurableObjectStorage("TENANT", { name: tenantId })).exec(statement)) as unknown[];

  const runTurn = async (id: string, hostId: string, memoryMib: number): Promise<void> => {
    const details = { ...SESSION_DETAILS, newestTurnId: id, openTurnIds: [id] };
    await store(
      `INSERT INTO session_records (session_id, is_open, state, entered_at, principal_id, persona_id, repository, harness, harness_version,
         model, host_id, box_id, box_memory_mib, box_disk_mib, last_turn_id, last_turn_state, last_turn_at, created_at, updated_at, details)
       VALUES ('${id}', 1, 'Running', 1, 'principal', 'persona', 'https://github.com/a/b', 'ClaudeCode', '1',
         'model', '${hostId}', '${id}', ${memoryMib}, 1024, '${id}', 'Open', 1, 1, 1, '${JSON.stringify(details)}')`,
    );
    await store(
      `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
       VALUES ('${id}', '${id}', 1, 'Running', 'Working', 1, '${hostId}', '${id}', 1, 1, 'prompt', '${JSON.stringify(TURN_DETAILS)}')`,
    );
  };

  const stopSession = async (id: string): Promise<void> => {
    await store(`UPDATE session_records SET state = 'Stopping' WHERE session_id = '${id}'`);
    await store(`UPDATE turn_records SET is_open = 0, state = 'Completed' WHERE turn_id = '${id}'`);
  };

  const start = async (own: { boxMemoryMib?: number } = {}, now = 10): Promise<Session> => {
    const { started } = (await call("startSession", {
      input: {
        principalId: "principal",
        startedBy: { kind: "Person", principalId: "principal" },
        hosts: [],
        harness: "ClaudeCode",
        harnessVersion: CLAUDE_CODE_VERSION,
        endpoint: "http://api.localhost",
        start: { personaId: "persona", repository: "https://github.com/a/b", prompt: "prompt", ...own },
      },
      now,
    })) as { started: { started: { session: Session } } };
    return started.started.session;
  };

  const queueSessions = async (count: number): Promise<void> => {
    for (let at = 0; at < count; at += 1) await start({}, 10 + at);
    assert.deepEqual(await store("SELECT count(*) AS queued FROM queued_starts"), [{ queued: count }]);
  };

  const connect = async (hostId: string, turnIds: string[], received = 0): Promise<Channel> => {
    const channel = dial({ origin, hostId, key: keys.privateKey, boxCapacity: QUEUED, received });
    await channel.welcome;
    await channel.beat({ sessionIds: turnIds, turnIds });
    return channel;
  };

  const patch = async (sessionId: string, boxMemoryMib: number): Promise<{ kind: string; session: Session }> =>
    (
      (await call("patchSession", { sessionId, patch: { boxMemoryMib } })) as {
        patched: { kind: string; session: Session };
      }
    ).patched;

  const sessionOf = async (sessionId: string): Promise<Session> =>
    ((await call("getSession", { sessionId })) as { session: Session }).session;

  const reservedOn = async (hostId: string): Promise<number | undefined> =>
    ((await call("listHostUsage", {})) as { usage: { hostId: string; memoryHeldMib: number }[] }).usage.find(
      (usage) => usage.hostId === hostId,
    )?.memoryHeldMib;

  const turnOf = async (turnId: string): Promise<Turn> => ((await call("getTurn", { turnId })) as { turn: Turn }).turn;

  const linesOf = async (turnId: string): Promise<number> => (await turnOf(turnId)).lineCount;

  await env.DB.prepare(
    `INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('${tenantId}', 't', 1, 1)`,
  ).run();
  await call("createSecretSet", {
    caller: { kind: "Person", principalId: "principal" },
    secretSet: {
      name: "secrets",
      secrets: [
        { kind: "Variable", name: "CLAUDE_CODE_OAUTH_TOKEN", value: "token" },
        { kind: "Variable", name: "GITHUB_TOKEN", value: "token" },
      ],
    },
    githubUser: { githubUserId: 1, login: "user" },
    now: 1,
  });
  await store(
    `INSERT INTO personas (persona_id, tenant_id, name, harness, tumpel_mcp, box_memory_mib, box_disk_mib, created_at, updated_at)
     VALUES ('persona', '${tenantId}', 'persona', 'ClaudeCode', 0, 1500, 1024, 1, 1)`,
  );
  await store(
    "INSERT INTO persona_secret_sets (persona_id, secret_set_id) SELECT 'persona', secret_set_id FROM secret_sets",
  );
  await env.STORE.put(personaFileKey(tenantId, "settings"), JSON.stringify({ model: "haiku" }));
  await store(
    `INSERT INTO persona_files (persona_id, path, digest, size_bytes, created_at, updated_at)
     VALUES ('persona', '.claude/settings.json', 'settings', 1, 1, 1)`,
  );
  for (const hostId of hostIds) {
    await env.DB.prepare(
      `INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, memory_oversubscription_percent, created_at, updated_at)
       VALUES ('${hostId}', '${tenantId}', '${hostId}', 'Enrolled', 'Amd64', 8, 68719476736, '${publicKey}', '1', 0, 1, 1)`,
    ).run();
    const host = await worker.getDurableObjectStorage("HOST", { name: hostId });
    await host.exec(`INSERT INTO host (host_id, public_key, revoked) VALUES ('${hostId}', '${publicKey}', 0)`);
  }
  return {
    tenant,
    call,
    store,
    runTurn,
    stopSession,
    start,
    queueSessions,
    patch,
    sessionOf,
    reservedOn,
    connect,
    turnOf,
    linesOf,
  };
};

const publish = (release: object | string): Promise<unknown> =>
  env.RELEASES.put(CURRENT_RELEASE_KEY, new TextEncoder().encode(JSON.stringify(release)));

before(async () => {
  origin = (await harness.listen()).url.href;
  await worker.applyD1Migrations("DB");
  env = (await worker.getEnv()) as LocalEnv;
  await publish(localRelease());
});

after(() => harness.close());

const claimOffer = async (channel: Channel): Promise<void> => {
  const { turnId, boxId } = await channel.next("TurnOffer");
  await channel.send({ type: "TurnClaim", turnId, boxId });
  await channel.next("TurnClaimed");
};

const boxGone = (id: string): HostMessage => ({ type: "BoxGone", sessionId: id, boxId: id });

const line = (turnId: string, firstLineSeq: number): HostMessage => ({
  type: "TurnLines",
  turnId,
  firstLineSeq,
  lines: ["{}"],
});

test("two hosts that free room at once start every queued session and keep every transcript line", async (t) => {
  const hostIds = ["one", "two"];
  const { store, runTurn, queueSessions, connect, linesOf } = await openTenant("queued", hostIds);
  const channels = new Map<string, Channel>();
  for (const hostId of hostIds) {
    await runTurn(`full-${hostId}`, hostId, 16_000);
    await runTurn(`talking-${hostId}`, hostId, 64);
    const channel = await connect(hostId, [`full-${hostId}`, `talking-${hostId}`]);
    t.after(channel.close);
    channels.set(hostId, channel);
  }
  await queueSessions(QUEUED);

  const started = Promise.withResolvers<void>();
  let claims = 0;
  const claimOffers = async (channel: Channel): Promise<void> => {
    for (;;) {
      await claimOffer(channel);
      claims += 1;
      if (claims === QUEUED) started.resolve();
    }
  };
  await Promise.all([
    started.promise,
    ...[...channels].flatMap(([hostId, channel]) => [
      Promise.race([claimOffers(channel), started.promise]),
      channel.send(boxGone(`full-${hostId}`)),
      ...Array.from({ length: LINES }, (_, at) => channel.send(line(`talking-${hostId}`, at + 1))),
    ]),
  ]);

  assert.deepEqual(
    await store("SELECT state, count(*) AS turns FROM turn_records WHERE turn_id NOT LIKE 'full-%' GROUP BY state"),
    [{ state: "Running", turns: QUEUED + hostIds.length }],
  );
  for (const hostId of hostIds) assert.equal(await linesOf(`talking-${hostId}`), LINES);
});

test("a turn keeps every line when the tenant runs out of call depth while it handles one", async (t) => {
  const { tenant, runTurn, connect, linesOf } = await openTenant("talks", ["talks"]);
  await runTurn("talking", "talks", 64);
  const broken = await connect("talks", ["talking"]);
  await tenant().failNext("Depth");
  for (const at of [1, 2, 3]) void broken.send(line("talking", at));
  assert.equal((await broken.closed).code, CloseCode.StoreFailed);

  const again = await connect("talks", ["talking"], broken.received());
  t.after(again.close);
  await Promise.all(broken.unacked().map(again.send));
  assert.equal(await linesOf("talking"), 3);
});

for (const messageType of ["TurnLines", "TurnComplete", "SnapshotDone"] as const) {
  for (const when of ["Before", "After"] as const) {
    test(`a turn completes with every line when a release resets the tenant ${when.toLowerCase()} it handles ${messageType}`, async (t) => {
      const id = `ends-${messageType}-${when}`;
      const { tenant, runTurn, connect, turnOf } = await openTenant(id, [id]);
      await runTurn("ending", id, 64);
      let channel = await connect(id, ["ending"]);
      t.after(() => channel.close());
      const deliver = async (message: HostMessage): Promise<void> => {
        if (message.type !== messageType) return channel.send(message);
        await tenant().resetOn({ messageType, when });
        void channel.send(message);
        assert.equal((await channel.closed).code, CloseCode.StoreFailed);
        const unacked = channel.unacked();
        channel = await connect(id, ["ending"], channel.received());
        await Promise.all(unacked.map(channel.send));
      };

      await deliver({ type: "TurnLines", turnId: "ending", firstLineSeq: 1, lines: ["{}", RESULT] });
      await deliver({ type: "TurnComplete", turnId: "ending", lastLineSeq: 2, completedAt: new Date().toISOString() });
      const { snapshotId, storageKey } = await channel.next("SnapshotRequest");
      await env.STORE.put(storageKey, "snapshot");
      await deliver({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });

      const { state, lineCount } = await turnOf("ending");
      assert.deepEqual({ state, lineCount }, { state: "Completed", lineCount: 2 });
    });
  }
}

for (const failure of ["Read", "Lookup"] as const) {
  test(`a queued turn starts on the next heartbeat when its preparation runs out of call depth at a ${failure}`, async (t) => {
    const hostId = `waits-${failure}`;
    const { tenant, store, runTurn, stopSession, queueSessions, connect } = await openTenant(hostId, [hostId]);
    await runTurn("full", hostId, 16_000);
    const channel = await connect(hostId, ["full"]);
    t.after(channel.close);
    await queueSessions(1);
    await stopSession("full");
    await tenant().failNext(failure);
    await channel.send(boxGone("full"));
    assert.deepEqual(await store("SELECT failed_tries FROM offer_tries"), [{ failed_tries: 1 }]);
    await Promise.all([claimOffer(channel), channel.beat({ sessionIds: [], turnIds: [] })]);
    assert.deepEqual(await store("SELECT * FROM offer_tries"), []);
  });
}

for (const { failure, reason, subscribed, refused } of [
  { failure: "Read", reason: "StorageFailed", subscribed: "Ended", refused: "Failed" },
  { failure: "Lookup", reason: "Undelivered", subscribed: "Active", refused: "Created" },
] as const) {
  test(`a queued turn whose preparation always fails at a ${failure} ends ${reason} after ten tries`, async (t) => {
    const hostId = `never-${failure}`;
    const opened = await openTenant(hostId, [hostId]);
    const { tenant, call, store, runTurn, stopSession, queueSessions, connect, turnOf } = opened;
    await runTurn("full", hostId, 16_000);
    const channel = await connect(hostId, ["full"]);
    t.after(channel.close);
    await queueSessions(1);
    const [queued] = (await store("SELECT session_id AS sessionId, turn_id AS turnId FROM queued_starts")) as {
      sessionId: string;
      turnId: string;
    }[];
    assert.ok(queued);
    const { subscription } = await planFor(call, queued.sessionId);
    assert.ok(subscription);
    await stopSession("full");
    await tenant().failNext(failure, Number.POSITIVE_INFINITY);
    await channel.send(boxGone("full"));
    const tries: unknown[] = [];
    for (let beats = 0; (await turnOf(queued.turnId)).state === "Offered" && beats < 20; beats += 1) {
      tries.push(...(await store("SELECT failed_tries FROM offer_tries")));
      await channel.beat({ sessionIds: [], turnIds: [] });
    }
    assert.deepEqual(
      tries,
      Array.from({ length: 9 }, (_, at) => ({ failed_tries: at + 1 })),
    );
    const turn = await turnOf(queued.turnId);
    assert.deepEqual({ state: turn.state, reason: turn.reason }, { state: "Failed", reason });
    assert.deepEqual(await store("SELECT * FROM offer_tries"), []);
    const { subscriptionId } = subscription;
    const read = (await call("getSubscription", { subscriptionId })) as { subscription: { state: string } };
    assert.equal(read.subscription.state, subscribed);
    assert.equal((await planFor(call, queued.sessionId)).kind, refused);
  });
}

test("a queued turn starts after a release resets the tenant while the freed box's queue prepares it", async (t) => {
  const { tenant, runTurn, stopSession, queueSessions, connect } = await openTenant("released", ["released"]);
  await runTurn("full", "released", 16_000);
  const broken = await connect("released", ["full"]);
  await queueSessions(1);
  await stopSession("full");
  await tenant().hold("Lookup");
  void broken.send({ type: "BoxSuspended", sessionId: "full", boxId: "full", diskBytes: 1 });
  await tenant().reached();
  await assert.rejects(tenant().reset());
  assert.equal((await broken.closed).code, CloseCode.StoreFailed);

  const again = await connect("released", [], broken.received());
  t.after(again.close);
  await Promise.all(broken.unacked().map(again.send));
  await Promise.all([claimOffer(again), again.beat({ sessionIds: [], turnIds: [] })]);
});

test("a queued turn waits when its host closes and its credential is refused while the offer is prepared", async (t) => {
  const opened = await openTenant("lost", ["leaves", "stays"]);
  const { tenant, store, runTurn, stopSession, queueSessions, connect } = opened;
  await runTurn("full-leaves", "leaves", 16_000);
  await runTurn("full-stays", "stays", 16_000);
  const leaves = await connect("leaves", ["full-leaves"]);
  const stays = await connect("stays", ["full-stays"]);
  t.after(stays.close);
  await queueSessions(1);
  await stopSession("full-leaves");
  await tenant().hold("Lookup");
  void leaves.send(boxGone("full-leaves"));
  await tenant().reached();
  leaves.close();
  await env.HOST.getByName("leaves").untilClosed();
  await store("DELETE FROM secret_set_github_users");
  await tenant().release();

  await store("INSERT INTO secret_set_github_users SELECT secret_set_id, 1, 'user', 1 FROM secret_sets");
  await Promise.all([claimOffer(stays), stays.send(boxGone("full-stays"))]);
});

test("a turn that its updating host hands over waits for a host when the next one is gone", async (t) => {
  const { runTurn, queueSessions, connect } = await openTenant("handed", ["updates", "gone"]);
  await runTurn("full", "updates", 16_000);
  const updates = await connect("updates", ["full"]);
  t.after(updates.close);
  await queueSessions(1);
  void updates.send(boxGone("full"));
  const { turnId } = await updates.next("TurnOffer");
  const gone = await connect("gone", []);
  gone.close();
  await env.HOST.getByName("gone").untilClosed();
  const failedAt = new Date().toISOString();
  await updates.send({ type: "TurnFailed", turnId, reason: "HostUpdating", detail: "updating", failedAt });
  const { sessionId, boxId } = await updates.next("BoxDiscard");
  await Promise.all([claimOffer(updates), updates.send({ type: "BoxGone", sessionId, boxId })]);
});

const HOUR = 3_600_000;

const planFor = async (
  call: (operation: string, input: object) => Promise<object>,
  sessionId: string,
  { now = Date.now(), lifetimeMs = HOUR, events = ["TurnFailed"], crewTags = [] as string[] } = {},
) => {
  const expiresAt = new Date(now + lifetimeMs).toISOString();
  const subscription = { sessionId, prompt: "The plan", goal: "goal", events, crewTags, expiresAt };
  return ((await call("createSubscription", { subscription, now })) as { created: Created }).created;
};

test("a queued session takes a subscription, and its first delivery holds the crew event that came before it ran", async (t) => {
  const { call, store, runTurn, stopSession, queueSessions, connect } = await openTenant("planned", ["planned"]);
  await runTurn("full", "planned", 16_000);
  await runTurn("crew", "planned", 64);
  const channel = await connect("planned", ["full", "crew"]);
  t.after(channel.close);
  await queueSessions(1);
  const [queued] = (await store("SELECT session_id AS sessionId FROM queued_starts")) as { sessionId: string }[];
  assert.ok(queued);

  const created = await planFor(call, queued.sessionId);
  assert.equal(created.kind, "Created");
  const subscriptionId = created.subscription?.subscriptionId;
  const failedAt = new Date().toISOString();
  await channel.send({ type: "TurnFailed", turnId: "crew", reason: "HarnessExited", detail: "crew broke", failedAt });
  await call("pauseSubscription", { subscriptionId, message: "wait", now: Date.now() });
  await call("resumeSubscription", { subscriptionId, now: Date.now() });
  const { subscriptions } = (await call("listSubscriptions", { filter: { sessionId: queued.sessionId } })) as {
    subscriptions: { subscriptionId: string; state: string }[];
  };
  assert.deepEqual(
    subscriptions.map(({ subscriptionId, state }) => ({ subscriptionId, state })),
    [{ subscriptionId, state: "Active" }],
  );

  await stopSession("full");
  void channel.send(boxGone("full"));
  const { turnId, boxId } = await channel.next("TurnOffer");
  await channel.send({ type: "TurnClaim", turnId, boxId });
  await channel.send({ type: "TurnFailed", turnId, reason: "HarnessExited", detail: "first turn ended", failedAt });
  const delivery = await channel.next("TurnOffer");
  assert.equal(delivery.sessionId, queued.sessionId);
  assert.match(delivery.prompt, /The plan[\s\S]*crew broke/);
});

const turnRequests = async (tenantId: string, id: string, now: number) => {
  const principalId = `person-${tenantId}`;
  for (const statement of [
    `INSERT INTO principals (principal_id, email, created_at, updated_at) VALUES ('${principalId}', '${tenantId}@localhost', 1, 1)`,
    `INSERT INTO memberships (tenant_id, principal_id, role, created_at) VALUES ('${tenantId}', '${principalId}', 'Member', 1)`,
  ])
    await env.DB.prepare(statement).run();
  const key = await keyStoreOf({ SECRETS_KEK }).signingKey(TURN_TOKEN_SIGNING_PURPOSE);
  const token = await mintTurnToken(key, { tenantId, principalId, sessionId: id, turnId: id, expiresAt: now + HOUR });
  return (path: string, init: RequestInit): Promise<Response> =>
    fetch(new URL(path, origin), { ...init, headers: { authorization: `Bearer ${token}` } });
};

test("a crew session that passes the soft limit shows in its foreman's next turn and in the events of that session", async (t) => {
  const { tenant, call, store, runTurn, stopSession, queueSessions, connect } = await openTenant("noisy", ["noisy"]);
  await runTurn("full", "noisy", 16_000);
  await runTurn("crew", "noisy", 64);
  await store(
    "UPDATE session_records SET details = json_set(details, '$.tags', json_array('crew:x')) WHERE session_id = 'crew'",
  );
  await store("UPDATE personas SET tumpel_mcp = 1");
  const channel = await connect("noisy", ["full", "crew"]);
  t.after(channel.close);
  await queueSessions(1);
  const [queued] = (await store("SELECT session_id AS sessionId FROM queued_starts")) as { sessionId: string }[];
  assert.ok(queued);
  const created = await planFor(call, queued.sessionId, { events: ["SoftLimitPassed"], crewTags: ["crew:x"] });
  assert.equal(created.kind, "Created");

  const writes = {
    soft: { perMinute: SOFT_WRITES, burst: SOFT_WRITES },
    hard: { perMinute: 2 * SOFT_WRITES, burst: 2 * SOFT_WRITES },
  };
  await env.DB.prepare(
    `INSERT INTO tenant_limit_overrides (tenant_id, overrides, updated_at) VALUES ('noisy', '${JSON.stringify({ writes })}', 1)`,
  ).run();
  const request = await turnRequests("noisy", "crew", await tenant().pass(MINUTE));
  for (let sent = 0; sent <= SOFT_WRITES; sent += 1) {
    const response = await request("/v1/crews/none", { method: "DELETE" });
    assert.equal(response.status, 404);
  }

  const filter = { events: [], sessionId: "crew", triggerId: null, afterEventId: 0 };
  const { listed } = (await call("listEvents", filter)) as { listed: { page: { events: object[] } } };
  const signal = listed.page.events.find((event) => "event" in event && event.event === "SoftLimitPassed");
  assert.ok(signal);
  assert.deepEqual("most" in signal && signal.most, {
    client: { kind: "Session", sessionId: "crew" },
    used: SOFT_WRITES + 1,
    calls: [{ call: "DELETE /v1/crews/{crewId}", used: SOFT_WRITES + 1 }],
  });

  await stopSession("full");
  void channel.send(boxGone("full"));
  const { turnId, boxId } = await channel.next("TurnOffer");
  await channel.send({ type: "TurnClaim", turnId, boxId });
  const failedAt = new Date().toISOString();
  await channel.send({ type: "TurnFailed", turnId, reason: "HarnessExited", detail: "first turn ended", failedAt });
  const delivery = await channel.next("TurnOffer");
  assert.equal(delivery.sessionId, queued.sessionId);
  assert.ok(delivery.prompt.includes(JSON.stringify(signal)));
});

for (const ending of ["stopSession", "archiveSession", "cancelTurn", "deleteSession"]) {
  test(`${ending} on a queued start ends its subscription and leaves none of it behind`, async (t) => {
    const hostId = `ends-${ending}`;
    const { call, store, runTurn, queueSessions, connect } = await openTenant(hostId, [hostId]);
    await runTurn("full", hostId, 16_000);
    const channel = await connect(hostId, ["full"]);
    t.after(channel.close);
    await queueSessions(1);
    const [queued] = await store("SELECT session_id AS sessionId, turn_id AS turnId FROM queued_starts");
    const { sessionId, turnId } = queued as { sessionId: string; turnId: string };
    const { subscription } = await planFor(call, sessionId);
    assert.ok(subscription);
    const { subscriptionId } = subscription;

    const cancelledBy = "a person";
    await call(ending, { ...(ending === "cancelTurn" ? { turnId } : { sessionId }), cancelledBy, now: Date.now() });

    const filter = { events: ["SubscriptionEnded"], sessionId, triggerId: null, afterEventId: 0 };
    const { listed } = (await call("listEvents", filter)) as { listed: { page: { events: { reason: string }[] } } };
    assert.deepEqual(
      listed.page.events.map(({ reason }) => reason),
      ["SessionArchived"],
    );
    assert.deepEqual(await call("getSubscription", { subscriptionId }), { subscription: null });
  });
}

const waitingWithPlan = async (tenantId: string, lifetimeMs: number) => {
  const opened = await openTenant(tenantId, [tenantId]);
  const { tenant, call, store, runTurn, stopSession, queueSessions, connect } = opened;
  for (const [id, memoryMib] of [
    ["full", 16_000],
    ["crew", 64],
    ["other", 64],
  ] as const)
    await runTurn(id, tenantId, memoryMib);
  const channel = await connect(tenantId, ["full", "crew", "other"]);
  await queueSessions(1);
  const [queued] = (await store("SELECT session_id AS sessionId FROM queued_starts")) as { sessionId: string }[];
  assert.ok(queued);
  const { sessionId } = queued;
  const { subscription } = await planFor(call, sessionId, { now: await tenant().pass(0), lifetimeMs });
  assert.ok(subscription);
  const { subscriptionId } = subscription;
  return {
    tenant,
    channel,
    failCrew: () =>
      channel.send({
        type: "TurnFailed",
        turnId: "crew",
        reason: "HarnessExited",
        detail: "crew broke",
        failedAt: new Date().toISOString(),
      }),
    stopOther: async () => {
      await stopSession("other");
      await channel.send(boxGone("other"));
    },
    place: async () => {
      await channel.beat({ sessionIds: ["full"], turnIds: ["full"] });
      await stopSession("full");
      await Promise.all([claimOffer(channel), channel.send(boxGone("full"))]);
    },
    read: async () =>
      ((await call("getSubscription", { subscriptionId })) as { subscription: Record<string, unknown> }).subscription,
    turns: async () => ((await call("listTurns", { sessionId, limit: 10 })) as { turns: unknown[] }).turns.length,
  };
};

for (const lost of ["a crew event", "only unrelated events"]) {
  test(`a session placed after the event log lost ${lost} pauses its subscription and gets no turn for it`, async (t) => {
    const id = lost === "a crew event" ? "lost-crew" : "lost-other";
    const { tenant, channel, failCrew, stopOther, place, read, turns } = await waitingWithPlan(id, 30 * 24 * HOUR);
    t.after(channel.close);
    await (lost === "a crew event" ? failCrew() : stopOther());
    await tenant().pass(8 * 24 * HOUR);
    await place();
    const { state, reason } = await read();
    assert.equal(state, "Paused");
    assert.match((reason as { message: string }).message, /crew events may have left the event log unread/);
    assert.equal(await turns(), 1);
  });
}

test("the alarm ends the subscription of a session that is still queued when it expires", async (t) => {
  const { tenant, channel, read } = await waitingWithPlan("expires", HOUR);
  t.after(channel.close);
  await tenant().pass(HOUR);
  await tenant().ring();
  const { state, reason } = await read();
  assert.deepEqual({ state, reason }, { state: "Ended", reason: "Expired" });
});

test("a session placed after its subscription expired but before the alarm gets no turn for it", async (t) => {
  const { tenant, channel, failCrew, place, read, turns } = await waitingWithPlan("expired", HOUR);
  t.after(channel.close);
  await failCrew();
  await tenant().pass(HOUR);
  await place();
  assert.equal(await turns(), 1);
  const { state, reason } = await read();
  assert.deepEqual({ state, reason }, { state: "Ended", reason: "Expired" });
});

const sendAs = async (request: Awaited<ReturnType<typeof turnRequests>>, sessionId: string): Promise<string> => {
  const response = await request(`/v1/sessions/${sessionId}/turns`, { method: "POST", body: '{"prompt":"next"}' });
  assert.equal(response.status, 200);
  return ((await response.json()) as { turnId: string }).turnId;
};

const endTurn = async (channel: Channel, { turnId, boxId }: { turnId: string; boxId: string }): Promise<void> => {
  await channel.send({ type: "TurnClaim", turnId, boxId });
  await channel.next("TurnClaimed");
  const failedAt = new Date().toISOString();
  await channel.send({ type: "TurnFailed", turnId, reason: "HarnessExited", detail: "ended", failedAt });
};

test("a start reserves and offers its own memory or else its persona's, and keeps that number while it is Queued", async (t) => {
  const { store, runTurn, stopSession, start, sessionOf, reservedOn, connect } = await openTenant("sized", ["sized"]);
  await store("UPDATE personas SET box_memory_mib = 4096");
  await runTurn("full", "sized", 13_000);
  const channel = await connect("sized", ["full"]);
  t.after(channel.close);

  const placed = await start({ boxMemoryMib: 2048 });
  const offer = await channel.next("TurnOffer");
  assert.deepEqual([offer.sessionId, offer.boxMemoryMib], [placed.sessionId, 2048]);
  assert.equal(await reservedOn("sized"), 13_000 + 2048);

  const own = await start({ boxMemoryMib: 3000 }, 20);
  const persona = await start({}, 30);
  await store("UPDATE personas SET box_memory_mib = 1024");
  for (const [{ sessionId }, boxMemoryMib] of [
    [own, 3000],
    [persona, 4096],
  ] as const) {
    const read = await sessionOf(sessionId);
    assert.deepEqual([read.state, read.boxMemoryMib], ["Queued", boxMemoryMib]);
  }
  await stopSession("full");
  await channel.send(boxGone("full"));
  const offers = [await channel.next("TurnOffer"), await channel.next("TurnOffer")];
  assert.deepEqual(
    offers.map(({ boxMemoryMib }) => boxMemoryMib),
    [3000, 4096],
  );
  assert.equal(await reservedOn("sized"), 2048 + 3000 + 4096);
});

test("a changed memory leaves the box that is up alone and counts for each next box: a send, a wait for room and a move", async (t) => {
  const opened = await openTenant("changed", ["home", "away"]);
  const { tenant, store, runTurn, stopSession, start, patch, sessionOf, reservedOn, connect } = opened;
  await runTurn("full", "away", 16_000);
  await runTurn("caller", "away", 64);
  const home = await connect("home", []);
  const away = await connect("away", ["full", "caller"]);
  t.after(home.close);
  t.after(away.close);
  const { sessionId } = await start({ boxMemoryMib: 2048 });
  const request = await turnRequests("changed", "caller", await tenant().pass(0));
  const send = () => sendAs(request, sessionId);
  const stopBox = () => store(`UPDATE session_records SET state = 'Stopped' WHERE session_id = '${sessionId}'`);
  await endTurn(home, await home.next("TurnOffer"));

  const { session } = await patch(sessionId, 3072);
  assert.deepEqual([session.state, session.boxMemoryMib], ["Idle", 3072]);
  await send();
  const warm = await home.next("TurnOffer");
  assert.equal(warm.boxMemoryMib, 2048);
  assert.equal(await reservedOn("home"), 2048);
  await endTurn(home, warm);

  await stopBox();
  await send();
  const sent = await home.next("TurnOffer");
  assert.equal(sent.boxMemoryMib, 3072);
  assert.equal(await reservedOn("home"), 3072);
  await endTurn(home, sent);

  await stopBox();
  await runTurn("busy", "home", 14_000);
  await patch(sessionId, 4096);
  await send();
  assert.equal(await reservedOn("home"), 14_000);
  await stopSession("busy");
  await home.send(boxGone("busy"));
  const waited = await home.next("TurnOffer");
  assert.equal(waited.boxMemoryMib, 4096);
  assert.equal(await reservedOn("home"), 4096);

  await stopSession("full");
  await away.send(boxGone("full"));
  const failedAt = new Date().toISOString();
  const { turnId } = waited;
  await tenant().hold("Fleet");
  const handedOver = home.send({ type: "TurnFailed", turnId, reason: "HostUpdating", detail: "updating", failedAt });
  await tenant().reached();
  await patch(sessionId, 5120);
  assert.equal(await reservedOn("home"), 4096);
  await tenant().release();
  await handedOver;
  assert.equal((await away.next("TurnOffer")).boxMemoryMib, 5120);
  assert.equal(await reservedOn("away"), 64 + 5120);
  assert.equal((await sessionOf(sessionId)).boxMemoryMib, 5120);
});

test("a turn that moves to another host shows the box of its last claim, and drops what the host before it reports", async (t) => {
  const { call, start, patch, connect, turnOf } = await openTenant("moving", ["before", "next"]);
  const before = await connect("before", []);
  t.after(before.close);
  const { sessionId } = await start({ boxMemoryMib: 2048 });
  const { turnId, boxId } = await before.next("TurnOffer");
  await before.send({ type: "TurnClaim", turnId, boxId });
  assert.equal((await turnOf(turnId)).boxMemory?.reservedMib, 2048);

  await patch(sessionId, 3072);
  const next = await connect("next", []);
  t.after(next.close);
  const failedAt = new Date().toISOString();
  await before.send({ type: "TurnFailed", turnId, reason: "HostUpdating", detail: "updating", failedAt });
  const offer = await next.next("TurnOffer");
  assert.equal((await turnOf(turnId)).boxMemory, undefined);
  await next.send({ type: "TurnClaim", turnId, boxId: offer.boxId });
  await call("recordTurnMemory", { hostId: "before", turns: [{ turnId, usedMib: 2000 }] });
  const { boxMemory } = await turnOf(turnId);
  assert.deepEqual([boxMemory?.reservedMib, boxMemory?.usedMib], [3072, undefined]);
});

test("a smaller memory places a Queued session at once", async (t) => {
  const { runTurn, start, patch, connect } = await openTenant("smaller", ["smaller"]);
  await runTurn("full", "smaller", 13_000);
  const channel = await connect("smaller", ["full"]);
  t.after(channel.close);
  const { sessionId, state } = await start({ boxMemoryMib: 8192 });
  assert.equal(state, "Queued");
  const { session } = await patch(sessionId, 2048);
  assert.deepEqual([session.state, session.boxMemoryMib], ["Running", 2048]);
  assert.equal((await channel.next("TurnOffer")).boxMemoryMib, 2048);
});

for (const step of ["Fleet", "Wake"] as const) {
  test(`a memory changed while a try places the Queued session with the old one wins, up to the ${step} read of that try`, async (t) => {
    const id = `races-${step}`;
    const { tenant, runTurn, stopSession, start, patch, sessionOf, reservedOn, connect } = await openTenant(id, [id]);
    await runTurn("full", id, 8000);
    await runTurn("other", id, 8000);
    const channel = await connect(id, ["full", "other"]);
    t.after(channel.close);
    const { sessionId } = await start({ boxMemoryMib: 3000 });
    await stopSession("full");
    await tenant().hold(step);
    const freed = channel.send(boxGone("full"));
    await tenant().reached();
    await patch(sessionId, 12_000);
    await tenant().release();
    await freed;
    const { state, boxMemoryMib } = await sessionOf(sessionId);
    assert.deepEqual([state, boxMemoryMib, await reservedOn(id)], ["Queued", 12_000, 8000]);

    await stopSession("other");
    await channel.send(boxGone("other"));
    assert.equal((await channel.next("TurnOffer")).boxMemoryMib, 12_000);
  });
}

test("a memory changed while the release is unreadable is refused with what to do and not stored, and the start waits on", async (t) => {
  const opened = await openTenant("unreadable", ["unreadable"]);
  const { tenant, runTurn, stopSession, start, sessionOf, connect } = opened;
  await runTurn("full", "unreadable", 16_000);
  const channel = await connect("unreadable", ["full"]);
  t.after(channel.close);
  t.after(() => publish(localRelease()));
  const { sessionId } = await start({ boxMemoryMib: 3000 });
  await publish("unreadable");
  const request = await turnRequests("unreadable", "full", await tenant().pass(RELEASE_CACHE_MS));

  const response = await request(`/v1/sessions/${sessionId}`, { method: "PATCH", body: '{"boxMemoryMib":2048}' });
  const { code, title, fix } = (await response.json()) as { code: string; title: string; fix: string };
  assert.deepEqual([response.status, code, title], [422, "ImageNotReleased", "The published release is unreadable"]);
  assert.equal(
    fix,
    "Ask the operator to publish a release with the release workflow, then change the memory again; until then the session waits with the memory it had",
  );
  const { state, boxMemoryMib } = await sessionOf(sessionId);
  assert.deepEqual([state, boxMemoryMib], ["Queued", 3000]);

  await publish(localRelease());
  await stopSession("full");
  await channel.send(boxGone("full"));
  assert.equal((await channel.next("TurnOffer")).boxMemoryMib, 3000);
});

const UNPLACEABLE = [
  { id: "unreadable", cause: "the release is unreadable", release: "unreadable", settings: "settings" },
  {
    id: "imageless",
    cause: "the release carries no image",
    release: { ...localRelease(), images: [], harnessLayers: [] },
    settings: "settings",
  },
  {
    id: "settingless",
    cause: "the persona's settings file cannot be read",
    release: localRelease(),
    settings: "missing",
  },
];

for (const { id, cause, release, settings } of UNPLACEABLE) {
  test(`a change of memory never ends a waiting start, also when ${cause} after its check`, async (t) => {
    const tenantId = `start-${id}`;
    const opened = await openTenant(tenantId, [tenantId]);
    const { tenant, store, runTurn, stopSession, start, patch, sessionOf, connect } = opened;
    await runTurn("full", tenantId, 16_000);
    const channel = await connect(tenantId, ["full"]);
    t.after(channel.close);
    t.after(() => publish(localRelease()));
    const { sessionId } = await start({ boxMemoryMib: 3000 });

    await tenant().hold("Fleet");
    const changed = patch(sessionId, 2048);
    await tenant().reached();
    await publish(release);
    await store(`UPDATE persona_files SET digest = '${settings}'`);
    await tenant().pass(RELEASE_CACHE_MS);
    await tenant().release();
    assert.equal((await changed).kind, "Patched");
    const { state, boxMemoryMib } = await sessionOf(sessionId);
    assert.deepEqual([state, boxMemoryMib], ["Queued", 2048]);

    await publish(localRelease());
    await store("UPDATE persona_files SET digest = 'settings'");
    await tenant().pass(RELEASE_CACHE_MS);
    await stopSession("full");
    await channel.send(boxGone("full"));
    assert.equal((await channel.next("TurnOffer")).boxMemoryMib, 2048);
  });

  test(`a change of memory never ends a turn that waits in a session that had a box, also when ${cause}`, async (t) => {
    const tenantId = `turn-${id}`;
    const opened = await openTenant(tenantId, [tenantId]);
    const { tenant, store, runTurn, stopSession, start, patch, sessionOf, turnOf, connect } = opened;
    const channel = await connect(tenantId, []);
    t.after(channel.close);
    t.after(() => publish(localRelease()));
    const { sessionId } = await start({ boxMemoryMib: 3000 });
    await endTurn(channel, await channel.next("TurnOffer"));
    await store(`UPDATE session_records SET state = 'Stopped' WHERE session_id = '${sessionId}'`);
    await runTurn("full", tenantId, 16_000);
    const turnId = await sendAs(await turnRequests(tenantId, "full", await tenant().pass(0)), sessionId);

    await publish(release);
    await store(`UPDATE persona_files SET digest = '${settings}'`);
    await tenant().pass(RELEASE_CACHE_MS);
    assert.equal((await patch(sessionId, 2048)).kind, "Patched");
    assert.equal((await turnOf(turnId)).state, "Offered");
    assert.equal((await sessionOf(sessionId)).boxMemoryMib, 2048);

    await publish(localRelease());
    await store("UPDATE persona_files SET digest = 'settings'");
    await tenant().pass(RELEASE_CACHE_MS);
    await stopSession("full");
    await channel.send(boxGone("full"));
    const offer = await channel.next("TurnOffer");
    assert.deepEqual([offer.turnId, offer.boxMemoryMib], [turnId, 2048]);
  });
}

test("a change of memory never ends a turn that waits in an Idle session whose host can no longer run its harness", async (t) => {
  const { store, runTurn, patch, turnOf, connect } = await openTenant("downgraded", ["downgraded"]);
  await runTurn("waiting", "downgraded", 3000);
  const channel = await connect("downgraded", ["waiting"]);
  t.after(channel.close);
  await store("UPDATE session_records SET state = 'Idle', harness = 'Antigravity'");
  await store("UPDATE turn_records SET state = 'Offered', phase = 'Waiting'");

  const { kind, session } = await patch("waiting", 2048);
  assert.deepEqual([kind, session.state, session.boxMemoryMib], ["Patched", "Idle", 2048]);
  assert.equal((await turnOf("waiting")).state, "Offered");
});

test("a turn that waits in a session that had a box outlasts a memory no host can hold, also when a host frees room", async (t) => {
  const opened = await openTenant("outgrown", ["outgrown"]);
  const { tenant, store, runTurn, stopSession, start, patch, turnOf, connect } = opened;
  const channel = await connect("outgrown", []);
  t.after(channel.close);
  const { sessionId } = await start({ boxMemoryMib: 3000 });
  await endTurn(channel, await channel.next("TurnOffer"));
  await store(`UPDATE session_records SET state = 'Stopped' WHERE session_id = '${sessionId}'`);
  await runTurn("full", "outgrown", 16_000);
  const turnId = await sendAs(await turnRequests("outgrown", "full", await tenant().pass(0)), sessionId);

  const { kind, session } = await patch(sessionId, 60_000);
  assert.deepEqual([kind, session.boxMemoryMib], ["Patched", 60_000]);
  assert.equal((await turnOf(turnId)).state, "Offered");
  await stopSession("full");
  await channel.send(boxGone("full"));
  assert.equal((await turnOf(turnId)).state, "Offered");

  await patch(sessionId, 2048);
  const offer = await channel.next("TurnOffer");
  assert.deepEqual([offer.turnId, offer.boxMemoryMib], [turnId, 2048]);
});

test("a turn that its updating host hands over outlasts a memory no other host can hold", async (t) => {
  const { start, patch, turnOf, connect } = await openTenant("outgrows", ["updating", "small"]);
  const updating = await connect("updating", []);
  t.after(updating.close);
  const { sessionId } = await start({ boxMemoryMib: 3000 });
  const { turnId } = await updating.next("TurnOffer");
  const small = await connect("small", []);
  t.after(small.close);

  await patch(sessionId, 60_000);
  const failedAt = new Date().toISOString();
  await updating.send({ type: "TurnFailed", turnId, reason: "HostUpdating", detail: "updating", failedAt });
  assert.equal((await turnOf(turnId)).state, "Offered");

  await patch(sessionId, 2048);
  const offer = await updating.next("TurnOffer");
  assert.deepEqual([offer.turnId, offer.boxMemoryMib], [turnId, 2048]);
});

test("a turn is told what to do when no host can hold the memory it asks for a Queued session, and when the session Failed", async (t) => {
  const { tenant, store, runTurn, stopSession, start, sessionOf, connect } = await openTenant("refused", ["refused"]);
  await runTurn("full", "refused", 16_000);
  await runTurn("caller", "refused", 64);
  const broken = "00000000-0000-4000-8000-000000000000";
  await runTurn(broken, "refused", 64);
  await store(`UPDATE turn_records SET is_open = 0, state = 'Completed' WHERE turn_id = '${broken}'`);
  await store(`UPDATE session_records SET state = 'Failed' WHERE session_id = '${broken}'`);
  const channel = await connect("refused", ["full", "caller"]);
  t.after(channel.close);
  const { sessionId } = await start({ boxMemoryMib: 3000 });
  const patchAsTurn = await turnRequests("refused", "caller", await tenant().pass(0));
  const refusal = async (id: string, boxMemoryMib: number) => {
    const response = await patchAsTurn(`/v1/sessions/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ boxMemoryMib }),
    });
    const { code, detail, fix } = (await response.json()) as { code: string; detail: string; fix: string };
    return { status: response.status, code, detail, fix };
  };

  assert.deepEqual(await refusal(sessionId, 60_000), {
    status: 409,
    code: "NoHostAvailable",
    detail:
      "the session's box needs 60000 MiB of memory and 1024 MiB of disk, and the largest admission budget of any host is 16384 MiB of memory and 400000 MiB of disk",
    fix: "Lower the session's boxMemoryMib or the persona's boxDiskMib, raise a host's oversubscription percent, or enrol a larger host, then change the memory again; until then the session waits with the memory it had",
  });
  const { state, boxMemoryMib } = await sessionOf(sessionId);
  assert.deepEqual([state, boxMemoryMib], ["Queued", 3000]);
  assert.deepEqual(await refusal(broken, 2048), {
    status: 409,
    code: "SessionFailed",
    detail: `session ${broken} failed, so it boots no box again and its memory cannot change`,
    fix: "Start a new session with this boxMemoryMib",
  });

  await stopSession("full");
  await channel.send(boxGone("full"));
  assert.equal((await channel.next("TurnOffer")).boxMemoryMib, 3000);
});
