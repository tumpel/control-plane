import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CloseCode, TenantApiProtocol } from "@tumpel/schemas";
import { createTestHarness, unstable_readConfig } from "wrangler";
import { type Channel, dial, type HostMessage } from "../../control-plane-test/test/channel.ts";
import { CLAUDE_CODE_VERSION } from "../src/harness-catalog.ts";
import { personaFileKey } from "../src/persona-files.ts";
import { CURRENT_RELEASE_KEY } from "../src/releases.ts";
import { emptySessionDetails, emptyTurnDetails } from "../src/tenant-records.ts";
import { localRelease } from "./release.ts";

type LocalEnv = {
  DB: { prepare(query: string): { run(): Promise<unknown> } };
  TENANT: {
    getByName(name: string): {
      handle(request: object): Promise<object>;
      failNext(failure: "Depth" | "Read" | "Lookup", failures?: number): Promise<void>;
      resetOn(reset: { messageType: HostMessage["type"]; when: "Before" | "After" }): Promise<void>;
      holdLookup(): Promise<void>;
      lookupStarted(): Promise<void>;
      finishLookup(): Promise<void>;
      reset(): Promise<void>;
    };
  };
  HOST: { getByName(name: string): { untilClosed(): Promise<void> } };
  RELEASES: { put(key: string, value: Uint8Array): Promise<unknown> };
  STORE: { put(key: string, value: string): Promise<unknown> };
};

type Turn = { state: string; reason?: string; detail?: string; lineCount: number };

const RESULT = JSON.stringify({ type: "result", subtype: "success", is_error: false });
const QUEUED = 16;
const LINES = 20;
const root = fileURLToPath(new URL("..", import.meta.url));
const harness = createTestHarness({
  root,
  workers: [
    {
      config: {
        ...unstable_readConfig({ config: `${root}/wrangler.jsonc` }),
        main: "local/call-depth-worker.ts",
        triggers: { crons: [] },
      },
      vars: { DASHBOARD_ORIGIN: "http://dashboard.localhost" },
      secrets: {
        R2_ACCOUNT_ID: "account",
        R2_ACCESS_KEY_ID: "key",
        R2_SECRET_ACCESS_KEY: "secret",
        RELEASES_ACCESS_KEY_ID: "key",
        RELEASES_SECRET_ACCESS_KEY: "secret",
        SECRETS_KEK: randomBytes(32).toString("base64"),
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

  const queueSessions = async (count: number): Promise<void> => {
    for (let at = 0; at < count; at += 1)
      await call("startSession", {
        input: {
          principalId: "principal",
          startedBy: { kind: "Person", principalId: "principal" },
          hosts: [],
          harness: "ClaudeCode",
          harnessVersion: CLAUDE_CODE_VERSION,
          endpoint: "http://api.localhost",
          start: { personaId: "persona", repository: "https://github.com/a/b", prompt: "prompt" },
        },
        now: 10 + at,
      });
    assert.deepEqual(await store("SELECT count(*) AS queued FROM queued_starts"), [{ queued: count }]);
  };

  const connect = async (hostId: string, turnIds: string[], received = 0): Promise<Channel> => {
    const channel = dial({ origin, hostId, key: keys.privateKey, boxCapacity: QUEUED, received });
    await channel.welcome;
    await channel.beat({ sessionIds: turnIds, turnIds });
    return channel;
  };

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
  return { tenant, call, store, runTurn, stopSession, queueSessions, connect, turnOf, linesOf };
};

before(async () => {
  origin = (await harness.listen()).url.href;
  await worker.applyD1Migrations("DB");
  env = (await worker.getEnv()) as LocalEnv;
  await env.RELEASES.put(CURRENT_RELEASE_KEY, new TextEncoder().encode(JSON.stringify(localRelease())));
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
  for (const when of ["Before", "After", "OutOfDepth"] as const) {
    const failure = {
      Before: "a release resets the tenant before it handles",
      After: "a release resets the tenant after it handles",
      OutOfDepth: "the tenant runs out of call depth while it handles",
    }[when];
    test(`a turn completes with every line when ${failure} ${messageType}`, async (t) => {
      const id = `ends-${messageType}-${when}`;
      const { tenant, store, runTurn, connect, turnOf } = await openTenant(id, [id]);
      await runTurn("ending", id, 64);
      let channel = await connect(id, ["ending"]);
      t.after(() => channel.close());
      const deliver = async (message: HostMessage): Promise<void> => {
        if (message.type !== messageType) return channel.send(message);
        if (when === "OutOfDepth") await tenant().failNext("Depth");
        else await tenant().resetOn({ messageType, when });
        void channel.send(message);
        assert.equal((await channel.closed).code, CloseCode.StoreFailed);
        const unacked = channel.unacked();
        channel = await connect(id, ["ending"], channel.received());
        await Promise.all(unacked.map(channel.send));
      };

      await deliver({ type: "TurnLines", turnId: "ending", firstLineSeq: 1, lines: ["{}", RESULT] });
      await deliver({ type: "TurnComplete", turnId: "ending", lastLineSeq: 2, completedAt: new Date().toISOString() });
      const { snapshotId } = await channel.next("SnapshotRequest");
      const [asked] = await store(
        "SELECT json_extract(details, '$.snapshotRequests[0].storageKey') AS key FROM turn_records WHERE turn_id = 'ending'",
      );
      await env.STORE.put((asked as { key: string }).key, "snapshot");
      await deliver({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });

      const { state, lineCount } = await turnOf("ending");
      assert.deepEqual({ state, lineCount }, { state: "Completed", lineCount: 2 });
    });
  }
}

for (const [when, restarts] of [
  ["after the tenant read the orders before this one", false],
  ["when a release resets the tenant after the order", true],
] as const) {
  test(`a turn whose row does not name its asked snapshot keeps that snapshot ${when}`, async (t) => {
    const id = restarts ? "asked-reset" : "asked-live";
    const turnIds = ["stored", "stopped", "unasked"];
    const { tenant, call, store, runTurn, connect, turnOf } = await openTenant(id, [id]);
    for (const turnId of turnIds) await runTurn(turnId, id, 64);
    await store("UPDATE turn_records SET state = 'Offered', phase = 'Offered'");
    const first = await connect(id, turnIds);
    t.after(first.close);
    for (const turnId of turnIds) {
      await first.send({ type: "TurnClaim", turnId, boxId: turnId });
      await first.next("TurnClaimed");
    }
    await first.beat({ sessionIds: turnIds, turnIds });
    const complete = (turnId: string): HostMessage => ({
      type: "TurnComplete",
      turnId,
      lastLineSeq: 1,
      completedAt: new Date().toISOString(),
    });
    const asked: Record<string, { snapshotId: string; storageKey: string; uploadExpiresAt: string }> = {};
    for (const turnId of ["stored", "stopped"]) {
      await first.send({ type: "TurnLines", turnId, firstLineSeq: 1, lines: [RESULT] });
      await first.send(complete(turnId));
      const { snapshotId, storageKey, uploadExpiresAt } = await first.next("SnapshotRequest");
      asked[turnId] = { snapshotId, storageKey, uploadExpiresAt };
    }
    const plans = await store(
      `SELECT turn_id AS id, json_extract(planned_snapshot, '$.snapshot.snapshotId') AS planned FROM turn_records
       WHERE turn_id != 'unasked' ORDER BY turn_id`,
    );
    assert.deepEqual(
      plans,
      ["stopped", "stored"].map((turnId) => ({ id: turnId, planned: asked[turnId]?.snapshotId })),
    );
    await store("UPDATE turn_records SET details = json_set(details, '$.snapshotRequests', json('[]'))");
    if (restarts) await assert.rejects(tenant().reset());
    await first.send(complete("stored"));
    first.close();

    const { beat, close, next, send } = await connect(id, turnIds, first.received());
    t.after(close);
    for (const _ of ["stored", "stopped"]) {
      const { turnId, snapshotId, storageKey, uploadExpiresAt } = await next("SnapshotRequest");
      assert.deepEqual({ snapshotId, storageKey, uploadExpiresAt }, asked[turnId]);
    }
    const outcomes = async (): Promise<string[]> =>
      Promise.all(turnIds.map(turnOf)).then((turns) => turns.map(({ state, reason }) => reason ?? state));
    await beat({ sessionIds: turnIds, turnIds: [] });
    assert.deepEqual(await outcomes(), ["Running", "Running", "HostDropped"]);
    await call("stopSession", { sessionId: "stopped", cancelledBy: "principal", now: Date.now() });
    for (const { snapshotId, storageKey } of Object.values(asked)) {
      await env.STORE.put(storageKey, "snapshot");
      await send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
    }
    assert.deepEqual(await outcomes(), ["Completed", "SnapshotNotStored", "HostDropped"]);
    const kept =
      "SELECT json_extract(details, '$.snapshots[0].snapshotId') AS id FROM session_records WHERE session_id = 'stopped'";
    assert.deepEqual(await store(kept), [{ id: asked.stopped?.snapshotId }]);
  });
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

for (const { failure, reason } of [
  { failure: "Read", reason: "StorageFailed" },
  { failure: "Lookup", reason: "Undelivered" },
] as const) {
  test(`a queued turn whose preparation always fails at a ${failure} ends ${reason} after ten tries`, async (t) => {
    const hostId = `never-${failure}`;
    const { tenant, store, runTurn, stopSession, queueSessions, connect, turnOf } = await openTenant(hostId, [hostId]);
    await runTurn("full", hostId, 16_000);
    const channel = await connect(hostId, ["full"]);
    t.after(channel.close);
    await queueSessions(1);
    const [queued] = (await store("SELECT turn_id AS turnId FROM queued_starts")) as { turnId: string }[];
    assert.ok(queued);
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
  });
}

test("a queued turn starts after a release resets the tenant while the freed box's queue prepares it", async (t) => {
  const { tenant, runTurn, stopSession, queueSessions, connect } = await openTenant("released", ["released"]);
  await runTurn("full", "released", 16_000);
  const broken = await connect("released", ["full"]);
  await queueSessions(1);
  await stopSession("full");
  await tenant().holdLookup();
  void broken.send({ type: "BoxSuspended", sessionId: "full", boxId: "full", diskBytes: 1 });
  await tenant().lookupStarted();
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
  await tenant().holdLookup();
  void leaves.send(boxGone("full-leaves"));
  await tenant().lookupStarted();
  leaves.close();
  await env.HOST.getByName("leaves").untilClosed();
  await store("DELETE FROM secret_set_github_users");
  await tenant().finishLookup();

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
