import assert from "node:assert/strict";
import { after, test } from "node:test";
import { ConnectorAccessTokenSchema, GitHubAccessTokenSchema } from "@tumpel/schemas";
import type { Channel } from "../../control-plane-test/test/channel.ts";
import { TURN_TOKEN_PURPOSE, turnToken } from "../src/connector-oauth.ts";
import { convertManifest } from "../src/github.ts";
import { storeApp } from "../src/github-store.ts";
import { keyStoreOf } from "../src/key-store.ts";
import { tenantApi } from "../src/tenant-api.ts";
import { chunkKey } from "../src/transcript.ts";
import {
  answerSnapshot,
  askSnapshot,
  complete,
  dial,
  ended,
  enrol,
  env,
  failedAt,
  gitHub,
  harness,
  IDLE,
  origin,
  pass,
  resent,
  restart,
  rowsIn,
  rowsWritten,
  runTurn,
  SECRETS_KEK,
  session,
  stopSession,
  store,
  TURN_DETAILS,
  turnRow,
  worker,
} from "./clocked-host.ts";

after(() => harness.close());

const GRACE_MS = 90_000;

const report = (hostId: string): Promise<Record<string, unknown>> =>
  rowsIn("TENANT", "tenant", `SELECT present, heard_at FROM host_reports WHERE host_id = '${hostId}'`);

const rate = (perMinute: number, burst: number) => ({ soft: { perMinute, burst }, hard: { perMinute, burst } });

const ownLimits = (tenantId: string, own: object): Promise<unknown> =>
  env.DB.prepare(
    `INSERT INTO tenant_limit_overrides (tenant_id, overrides, updated_at) VALUES ('${tenantId}', '${JSON.stringify(own)}', 1)`,
  ).run();

test("the host object writes two rows when it sets its alarm on a Hello and one per message it sends, and none for a heartbeat, a wake or an acknowledgement", async () => {
  await enrol("rows");
  await store(session("session", "rows", "Archived"));
  const host = env.HOST.getByName("rows");
  const written = (step: () => Promise<unknown>): Promise<number> => rowsWritten("rows", step);

  let channel: Channel | undefined;
  const hello = await written(async () => {
    channel = await dial("rows");
    await channel.beat(IDLE);
  });
  assert.ok(channel);
  const { beat, next, send, close } = channel;
  const heartbeat = await written(() => beat(IDLE));
  const wake = await written(() => host.raiseWake());
  const message = await written(async () => {
    await host.send({ type: "BoxDiscard", sessionId: "session", boxId: "box" });
    await next("BoxDiscard");
  });
  const acknowledgement = await written(() => beat(IDLE));
  const frame = await written(() => send({ type: "BoxGone", sessionId: "session", boxId: "box" }));
  assert.deepEqual(
    { hello, heartbeat, wake, message, acknowledgement, frame },
    { hello: 2, heartbeat: 0, wake: 0, message: 1, acknowledgement: 0, frame: 0 },
  );
  close();
});

test("a host that reconnects after a restart receives only the messages it has not acknowledged", async () => {
  await enrol("acked");
  await store(session("first", "acked", "Archived"));
  await store(session("second", "acked", "Archived"));
  const first = await dial("acked");
  await first.beat({ sessionIds: ["first"], turnIds: [] });
  assert.equal((await first.next("BoxDiscard")).sessionId, "first");
  await first.beat({ sessionIds: ["second"], turnIds: [] });
  await first.next("BoxDiscard");
  await worker.evictDurableObject("HOST", { name: "acked", webSockets: "close" });

  const second = await dial("acked", 1);
  assert.equal((await second.next("BoxDiscard")).sessionId, "second");
  second.close();
});

test("two heartbeats after a wake requeue an offer the host never took", async () => {
  await enrol("wake");
  await store(session("lost", "wake", "Running"));
  const channel = await dial("wake");
  for (let beat = 0; beat < 3; beat += 1) await channel.beat(IDLE);
  await store(
    `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
     VALUES ('lost', 'lost', 1, 'Offered', 'Offered', 1, 'wake', 'box', 1, 1, 'prompt', '${TURN_DETAILS}')`,
  );
  await store(
    `UPDATE session_records SET last_turn_id = 'lost', last_turn_state = 'Open',
       details = json_set(details, '$.newestTurnId', 'lost', '$.openTurnIds', json_array('lost'))
     WHERE session_id = 'lost'`,
  );
  const offer = (): Promise<Record<string, unknown>> =>
    rowsIn("TENANT", "tenant", "SELECT phase, unheld_heartbeats FROM turn_records WHERE turn_id = 'lost'");

  await channel.beat(IDLE);
  assert.deepEqual(await offer(), { phase: "Offered", unheld_heartbeats: 0 });
  await env.HOST.getByName("wake").raiseWake();
  await channel.beat(IDLE);
  assert.deepEqual(await offer(), { phase: "Offered", unheld_heartbeats: 1 });
  await channel.beat(IDLE);
  const requeued =
    "SELECT json_extract(details, '$.failure.offered') AS offered FROM turn_records WHERE turn_id = 'lost'";
  assert.equal((await rowsIn("TENANT", "tenant", requeued)).offered, 0);
  channel.close();
});

test("a turn whose harness printed its result before a restart completes after it with the whole cost of its lines, or none when an older release stored some", async () => {
  await enrol("results");
  const printed = { result: "Success" };
  const handover = { hostId: "results", variableNames: ["GITHUB_TOKEN", "ANTHROPIC_API_KEY"], createdAt: 1 };
  const handovers = [{ ...handover, credentialHandoverId: "handover", repositoryCredentialSource: "None" }];
  const priced = { handovers };
  for (const [turnId, details] of Object.entries({ copied: printed, sent: priced, crossed: priced })) {
    await runTurn(turnId, "results", details);
  }
  await env.STORE.put(chunkKey("tenant", "crossed", "crossed", 1, 1), "stored without a cost");
  const channel = await dial("results");
  const { send, next, close } = channel;
  const result = (costUSD: number): string =>
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      model_usage_since_last_result: { model: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, costUSD } },
    });
  const first = { type: "TurnLines" as const, turnId: "sent", firstLineSeq: 1, lines: [result(1.85)] };
  await send(first);
  await send(first);
  await send({ type: "TurnLines", turnId: "sent", firstLineSeq: 2, lines: ['{"type":"system"}', result(0.15)] });
  await send({ type: "TurnLines", turnId: "crossed", firstLineSeq: 2, lines: [result(0.15)] });
  await worker.evictDurableObject("TENANT", { name: "tenant" });

  const ended: Record<string, unknown> = {};
  for (const [turnId, lastLineSeq] of Object.entries({ copied: 0, sent: 3, crossed: 2 })) {
    await send({ type: "TurnComplete", turnId, lastLineSeq, completedAt: new Date().toISOString() });
    const request = await next("SnapshotRequest");
    assert.equal(request.turnId, turnId);
    await answerSnapshot(request, channel);
    const { turn } = await tenantApi(env.TENANT, "tenant").call("getTurn", { tenantId: "tenant", turnId });
    ended[turnId] = { state: turn?.state, cost: turn?.cost };
  }
  close();
  assert.deepEqual(ended, {
    copied: { state: "Completed", cost: undefined },
    sent: { state: "Completed", cost: { costBasis: "Billed", costMicroUsd: 2_000_000 } },
    crossed: { state: "Completed", cost: undefined },
  });
});

test("a turn cost takes its basis from the credential its own host was handed, and the next heartbeat's points wait for it", {
  timeout: 10_000,
}, async (t) => {
  await enrol("first");
  await store(session("moved", "second", "Idle"));
  const handovers = [
    { hostId: "first", variableNames: ["CLAUDE_CODE_OAUTH_TOKEN"] },
    { hostId: "second", variableNames: ["ANTHROPIC_API_KEY"] },
  ].map((handover, at) => ({
    ...handover,
    credentialHandoverId: `handover-${at}`,
    createdAt: at,
    repositoryCredentialSource: "None",
  }));
  await store(
    `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
     VALUES ('moved', 'moved', 0, 'Completed', 'Ended', 1, 'second', 'box', 1, 1, 'prompt',
       '${JSON.stringify({ ...JSON.parse(TURN_DETAILS), handovers })}')`,
  );
  const { beat, close } = await dial("first");
  t.after(close);
  const at = "2026-12-22T12:00:00+01:00";
  const costs = {
    instruments: [{ metric: "turn.cost", unit: "USD", kind: "Turn" as const, description: "What a turn cost." }],
    samples: [],
    turns: [
      {
        metric: "turn.cost",
        at,
        value: 61937,
        turnId: "moved",
        sessionId: "moved",
        dimensions: { harness: "ClaudeCode" },
      },
    ],
  };
  const load = {
    instruments: [{ metric: "host.load", unit: "1", kind: "Sample" as const, description: "The host's load." }],
    samples: [{ metric: "host.load", at, value: 1, dimensions: {} }],
    turns: [],
  };
  await Promise.all([beat(IDLE, undefined, costs), beat(IDLE, undefined, load)]);
  assert.deepEqual(await env.TENANT_METRICS.getByName("tenant").recorded(2), [
    {
      ...costs,
      turns: [{ ...costs.turns[0], dimensions: { harness: "ClaudeCode", hostId: "first", costBasis: "NotBilled" } }],
    },
    { ...load, samples: [{ ...load.samples[0], dimensions: { hostId: "first" } }] },
  ]);
});

test("a heartbeat moves the alarm once in 100 seconds, and a host that never returns after a restart is gone one grace after its last heartbeat", async () => {
  await enrol("lost");
  const { beat } = await dial("lost");
  const start = await pass("lost", 0);
  const moves: { second: number; rows: number }[] = [];
  for (let second = 10; second < 300; second += 10) {
    await pass("lost", 10_000);
    const rows = await rowsWritten("lost", () => beat(IDLE));
    if (rows > 0) moves.push({ second, rows });
  }
  assert.deepEqual(
    moves,
    [100, 200].map((second) => ({ second, rows: 2 })),
  );

  await worker.evictDurableObject("HOST", { name: "lost", webSockets: "close" });
  await pass("lost", GRACE_MS - 1);
  assert.equal((await report("lost")).present, 1);
  await pass("lost", 1);
  assert.deepEqual(await report("lost"), { present: 0, heard_at: start + 200_000 });
});

test("a host that returns after a restart stays present, and is gone one grace after its last heartbeat once it closes", async () => {
  await enrol("closed");
  await dial("closed");
  await pass("closed", GRACE_MS / 2);
  await worker.evictDurableObject("HOST", { name: "closed", webSockets: "close" });
  const { beat, close } = await dial("closed");
  const heardAt = await pass("closed", GRACE_MS / 3);
  await beat(IDLE);
  await pass("closed", GRACE_MS / 2);
  const rows = await rowsWritten("closed", () => {
    close();
    return env.HOST.getByName("closed").closeHandled();
  });
  assert.equal(rows, 2);

  await pass("closed", GRACE_MS / 2 - 1);
  assert.equal((await report("closed")).present, 1);
  await pass("closed", 1);
  assert.deepEqual(await report("closed"), { present: 0, heard_at: heardAt });
});

test("a host that falls silent with its socket open is gone when the alarm fires, and closing that socket writes no row", async () => {
  await enrol("silent");
  const { close } = await dial("silent");
  const heardAt = await pass("silent", 0);
  await pass("silent", 2 * GRACE_MS);
  assert.deepEqual(await report("silent"), { present: 0, heard_at: heardAt });
  const rows = await rowsWritten("silent", () => {
    close();
    return env.HOST.getByName("silent").closeHandled();
  });
  assert.equal(rows, 0);
});

test("a turn that hits its plan limit keeps its reason and is sent again at the reset when its host object cannot be asked at first", async (t) => {
  await enrol("limited");
  await runTurn("limited", "limited");
  const channel = await dial("limited");
  await env.HOST.getByName("limited").refuseAsk();
  const resetsAt = new Date((await pass("limited", 0)) + 3_600_000).toISOString();
  void channel.send({
    type: "TurnFailed",
    turnId: "limited",
    reason: "PlanLimitReached",
    detail: "limit reached",
    failedAt,
    resetsAt,
  });
  const second = await resent("limited", channel);
  t.after(second.close);
  assert.deepEqual(await ended("limited"), { state: "Failed", reason: "PlanLimitReached", stored: 0, failed: 0 });
  const { resendAt } = await rowsIn(
    "TENANT",
    "tenant",
    "SELECT json_extract(details, '$.resend.resendAt') AS resendAt FROM session_records WHERE session_id = 'limited'",
  );
  assert.equal(resendAt, resetsAt);
});

test("a heartbeat that could not ask the host object is repeated, and the turn still ends BoxLost after a Welcome", async (t) => {
  await enrol("unanswered");
  await runTurn("unanswered", "unanswered");
  const channel = await dial("unanswered");
  t.after(channel.close);
  await env.HOST.getByName("unanswered").refuseAsk();
  const first = channel.beat(IDLE);
  channel.beat(IDLE);
  await first;
  assert.deepEqual(await ended("unanswered"), { state: "Failed", reason: "BoxLost", stored: 0, failed: 0 });
});

test("a snapshot that only the host object holds survives a tenant restart, and completes its turn in three rows", async (t) => {
  await enrol("restarted");
  await runTurn("restarted", "restarted");
  const channel = await dial("restarted");
  t.after(channel.close);
  await channel.beat({ sessionIds: ["restarted"], turnIds: ["restarted"] });
  const request = await askSnapshot("restarted", channel);
  const before = await turnRow("restarted");
  await restart("TENANT", "tenant");

  await channel.beat({ sessionIds: ["restarted"], turnIds: [] });
  assert.deepEqual(await turnRow("restarted"), before);
  assert.equal(await rowsWritten("tenant", () => answerSnapshot(request, channel), "TENANT"), 3);
  assert.deepEqual(await ended("restarted"), { state: "Completed", reason: undefined, stored: 1, failed: 0 });
});

test("a running turn's box gets its tokens once its session may write no more", async () => {
  const now = await pass("unused", 0);
  await env.DB.prepare(
    "INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('spent', 'spent', 1, 1)",
  ).run();
  for (const statement of [
    `INSERT INTO personas (persona_id, tenant_id, name, harness, tumpel_mcp, box_memory_mib, box_disk_mib, created_at, updated_at)
     VALUES ('persona', 'spent', 'persona', 'ClaudeCode', 1, 4096, 20480, 1, 1)`,
    session("polls", "unused", "Running", "polls"),
    `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
     VALUES ('polls', 'polls', 1, 'Running', 'Working', ${now}, 'unused', 'box', ${now}, ${now}, 'prompt', '${TURN_DETAILS}')`,
  ])
    await rowsIn("TENANT", "spent", statement);
  const keyStore = keyStoreOf({ SECRETS_KEK });
  const converted = await convertManifest(fetch, gitHub.origin, "code");
  assert.ok(converted.ok);
  await storeApp(env.DB as Parameters<typeof storeApp>[0], keyStore, converted.value, null, 1);
  await env.DB.prepare(
    `INSERT INTO github_installations (installation_id, tenant_id, account_login, account_type, status, created_at, updated_at)
     VALUES (2001, 'spent', 'local-user', 'User', 'Active', 1, 1)`,
  ).run();

  await ownLimits("spent", { writes: rate(1, 1) });
  const write = async () =>
    tenantApi(env.TENANT, "spent").call("admit", {
      tenantId: "spent",
      sender: { kind: "Turn", turnId: "polls" },
      call: "POST /v1/sessions",
      kind: "Writes",
      budgets: "All",
      now,
    });
  assert.deepEqual([(await write()).kind, (await write()).kind], ["Admitted", "Refused"]);

  const key = await keyStore.signingKey(TURN_TOKEN_PURPOSE);
  const post = async (path: string, box: string, holder: string): Promise<unknown> => {
    const authorization = `Bearer ${box}${await turnToken(key, "spent", "polls", holder)}`;
    const headers = { authorization };
    const response = await fetch(new URL(`/v1/turns/polls/${path}`, origin), { method: "POST", headers });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
  };
  harness.clearLogs();
  const gitHubToken = await post("github-tokens/local-user", "box.", "github/box/local-user");
  assert.match(GitHubAccessTokenSchema.parse(gitHubToken).accessToken, /^installation-2001-token-\d+$/);
  const connectorToken = ConnectorAccessTokenSchema.parse(await post("connectors/tumpel/token", "", "tumpel"));
  assert.ok(Date.parse(connectorToken.expiresAt ?? "") > now);
  const answered = { message: "RequestAnswered", status: 200, tenantId: "spent", turnId: "polls" };
  assert.deepEqual(
    harness.getLogs().map(({ message }) => JSON.parse(message)),
    [
      { ...answered, call: "POST /v1/turns/{turnId}/github-tokens/{owner}" },
      { ...answered, call: "POST /v1/turns/{turnId}/connectors/{connectorId}/token" },
    ],
  );
});

test("a clone failure whose transcript could not be read stores no discard for the box that still runs its turn", async (t) => {
  const id = "unread-clone";
  await enrol(id);
  await runTurn(id, id);
  const channel = await dial(id);
  t.after(channel.close);
  await channel.beat({ sessionIds: [id], turnIds: [id] });
  const settled = async () => {
    const query = `SELECT count(*) AS discards FROM box_discards WHERE session_id = '${id}'`;
    const { discards } = await rowsIn("TENANT", "tenant", query);
    const { state, reason } = await ended(id);
    return { state, reason, discards };
  };
  const failClone = () =>
    channel.send({
      type: "TurnRepositoryCloneFailed",
      turnId: id,
      cause: "Other",
      detail: "git pull --quiet --ff-only in /root/workspace failed (exit status: 1); git reported: fatal: early EOF",
      failedAt,
    });

  await env.TENANT.getByName("tenant").refuseBucket("STORE", "list");
  await assert.rejects(failClone());
  assert.deepEqual(await settled(), { state: "Running", reason: undefined, discards: 0 });

  await failClone();
  assert.equal((await channel.next("BoxDiscard")).sessionId, id);
  assert.deepEqual(await settled(), { state: "Failed", reason: "RepositoryUnreachable", discards: 1 });
});

test("a turn that fails with a clone reason but keeps its box stores no discard", async (t) => {
  const id = "kept-clone";
  await enrol(id);
  await runTurn(id, id);
  const channel = await dial(id);
  t.after(channel.close);
  await channel.beat({ sessionIds: [id], turnIds: [id] });
  await channel.send({
    type: "TurnFailed",
    turnId: id,
    reason: "RepositoryCloneFailed",
    detail: "the clone failed",
    failedAt,
  });
  const query = `SELECT (SELECT state FROM session_records WHERE session_id = '${id}') AS state, (SELECT count(*) FROM box_discards WHERE session_id = '${id}') AS discards`;
  assert.deepEqual(await rowsIn("TENANT", "tenant", query), { state: "Idle", discards: 0 });
});

test("a host whose frame limit cannot be read keeps it, and its channel reads it again a minute later", async (t) => {
  const id = "unread-limit";
  await enrol(id);
  await store(session(id, id, "Archived"));
  const channel = await dial(id);
  t.after(channel.close);
  t.after(() => env.DB.prepare("DELETE FROM tenant_limit_overrides WHERE tenant_id = 'tenant'").run());
  const twoFrames = async () =>
    (await Promise.allSettled([1, 2].map(() => channel.send({ type: "BoxGone", sessionId: id, boxId: "box" })))).map(
      ({ status }) => status,
    );
  await channel.beat(IDLE);
  await env.DB.prepare("ALTER TABLE deployment_limits RENAME TO unreadable").run();
  await pass(id, 60_000);
  await channel.beat(IDLE);
  await env.DB.prepare("ALTER TABLE unreadable RENAME TO deployment_limits").run();
  await ownLimits("tenant", { hostFrames: rate(60, 1) });
  await channel.beat(IDLE);
  assert.deepEqual(await twoFrames(), ["fulfilled", "fulfilled"]);
  await pass(id, 60_000);
  await channel.beat(IDLE);
  assert.deepEqual(await twoFrames(), ["fulfilled", "rejected"]);
});

for (const burst of [2, 1]) {
  test(`a quiet host takes a lowered frame limit after a minute and sends a refused backlog again in order, with a burst of ${burst}`, async (t) => {
    const id = `burst-${burst}`;
    await enrol(id);
    await store(session(id, id, "Archived"));
    const channel = await dial(id);
    t.after(channel.close);
    const frame = { type: "BoxGone", sessionId: id, boxId: "box" } as const;
    const settled = async (sent: Promise<void>[]) => (await Promise.allSettled(sent)).map(({ status }) => status);
    const backlog = (count: number) => settled(Array.from({ length: count }, () => channel.send(frame)));
    t.after(() => env.DB.prepare("DELETE FROM tenant_limit_overrides WHERE tenant_id = 'tenant'").run());
    await ownLimits("tenant", { hostFrames: { soft: rate(1, 1).soft, hard: rate(60, burst).hard } });

    await channel.beat(IDLE);
    assert.deepEqual(await backlog(5), Array(5).fill("fulfilled"));
    await pass(id, 60_000);
    await channel.beat(IDLE);

    const size = 3 * burst;
    const waiting = size - burst;
    const refused = (count: number) => Array(count).fill("rejected");
    assert.deepEqual(await backlog(size), [...Array(burst).fill("fulfilled"), ...refused(waiting)]);
    for (let left = waiting; left > 0; left -= 1) {
      assert.deepEqual(await settled(channel.resend()), refused(left));
      await pass(id, 1_000);
      assert.deepEqual(await settled(channel.resend()), ["fulfilled", ...refused(left - 1)]);
    }
    await channel.beat(IDLE);

    const { listed } = await tenantApi(env.TENANT, "tenant").call("listEvents", {
      tenantId: "tenant",
      afterEventId: 0,
      events: ["SoftLimitPassed"],
      sessionId: null,
      triggerId: null,
    });
    assert.ok(listed.kind === "Read");
    const signals = listed.page.events.flatMap((event) =>
      event.event === "SoftLimitPassed" && event.most?.client.kind === "Host" && event.most.client.hostId === id
        ? [event]
        : [],
    );
    assert.deepEqual(
      signals.map(({ limit, most }) => ({ limit, most })),
      [
        {
          limit: "HostFrames",
          most: {
            client: { kind: "Host", hostId: id },
            used: Math.min(burst, 2),
            calls: [{ call: "BoxGone", used: Math.min(burst, 2) }],
          },
        },
      ],
    );
  });
}

const offerTurn = async (id: string): Promise<Channel> => {
  await enrol(id);
  await runTurn(id, id, { result: "Success" });
  await store(`UPDATE turn_records SET state = 'Offered', phase = 'Offered' WHERE turn_id = '${id}'`);
  return dial(id);
};

const steer = (turnId: string, prompt: string, now = Date.now()) =>
  tenantApi(env.TENANT, "tenant").call("steerTurn", {
    tenantId: "tenant",
    turnId,
    steer: { prompt },
    now,
  });

const steerIdOf = async (turnId: string, prompt: string): Promise<string> => {
  const { sent } = await steer(turnId, prompt);
  assert.equal(sent.kind, "Sent");
  return sent.kind === "Sent" ? sent.steer.steerId : "";
};

const steerStates = async (turnId: string): Promise<Record<string, string>> => {
  const { steers } = await tenantApi(env.TENANT, "tenant").call("listSteers", { tenantId: "tenant", turnId });
  return Object.fromEntries((steers ?? []).map(({ prompt, state }) => [prompt, state]));
};

const endEvent = async (turnId: string): Promise<Record<string, unknown>> => {
  const { event, missed } = await rowsIn(
    "TENANT",
    "tenant",
    `SELECT json_extract(value, '$.payload.event') AS event, json_extract(value, '$.payload.missedSteers') AS missed
     FROM event_pages, json_each(event_pages.events)
     WHERE json_extract(value, '$.payload.turnId') = '${turnId}'
       AND json_extract(value, '$.payload.event') IN ('TurnCompleted', 'TurnFailed')`,
  );
  return { event, missed };
};

test("a steer is pushed to the host of a turn that takes steers and reads Delivered once the host confirms it", async (t) => {
  const id = "pushed";
  const channel = await offerTurn(id);
  t.after(channel.close);
  const claim = { type: "TurnClaim", turnId: id, boxId: "box" } as const;
  await channel.send({ ...claim, takesSteers: true });

  const first = await steerIdOf(id, "use pnpm");
  assert.deepEqual(await channel.next("TurnSteer"), {
    type: "TurnSteer",
    turnId: id,
    steerId: first,
    prompt: "use pnpm",
  });
  assert.equal(await rowsWritten("tenant", () => channel.send(claim), "TENANT"), 0);
  const next = channel.next("TurnSteer");
  const answered = channel.beat({ sessionIds: [id], turnIds: [id] }).then(() => "no steer");
  assert.equal(await Promise.race([next, answered]), "no steer");
  assert.deepEqual(await steerStates(id), { "use pnpm": "Pending" });

  const second = await steerIdOf(id, "skip the docs");
  assert.equal((await next).steerId, first);
  assert.equal((await channel.next("TurnSteer")).steerId, second);
  await channel.send({ type: "TurnSteerDelivered", turnId: id, steerId: first });
  await channel.send({ type: "TurnSteerDelivered", turnId: id, steerId: first });
  assert.deepEqual(await steerStates(id), { "use pnpm": "Delivered", "skip the docs": "Pending" });
});

test("a host that was away gets the steers it did not confirm after its Welcome, oldest first", async (t) => {
  const id = "away";
  const first = await offerTurn(id);
  await first.send({ type: "TurnClaim", turnId: id, boxId: "box", takesSteers: true });
  await first.send({ type: "TurnSteerDelivered", turnId: id, steerId: await steerIdOf(id, "confirmed") });
  const unconfirmed = await steerIdOf(id, "unconfirmed");
  first.close();
  await env.HOST.getByName(id).closeHandled();
  await pass(id, 1);
  const missed = await steerIdOf(id, "sent while away");
  assert.deepEqual(await steerStates(id), {
    confirmed: "Delivered",
    unconfirmed: "Pending",
    "sent while away": "Pending",
  });

  const second = await dial(id, first.received());
  t.after(second.close);
  assert.equal((await second.next("TurnSteer")).steerId, unconfirmed);
  assert.equal((await second.next("TurnSteer")).steerId, missed);
});

test("the claim that sets a turn Running again decides anew whether the turn takes steers", async (t) => {
  const id = "claimed-again";
  const channel = await offerTurn(id);
  t.after(channel.close);
  const claim = { type: "TurnClaim", turnId: id, boxId: "box" } as const;
  await channel.send({ ...claim, takesSteers: true });
  const steerId = await steerIdOf(id, "use pnpm");
  await channel.next("TurnSteer");

  const offerAgain = `UPDATE turn_records SET state = 'Offered' WHERE turn_id = '${id}'`;
  await store(offerAgain);
  await channel.send({ ...claim, takesSteers: true });
  assert.equal((await channel.next("TurnSteer")).steerId, steerId);

  await store(offerAgain);
  await channel.send(claim);
  assert.deepEqual((await steer(id, "skip the docs")).sent, {
    kind: "Unsupported",
    detail: `turn ${id} runs in a box that takes no steer`,
  });
  const answered = channel.beat({ sessionIds: [id], turnIds: [id] }).then(() => "no steer");
  assert.equal(await Promise.race([channel.next("TurnSteer"), answered]), "no steer");
  assert.deepEqual(await steerStates(id), { "use pnpm": "Pending" });
});

test("a steer is refused when its turn is claimed again without takesSteers while the steer comes in", async (t) => {
  const id = "claimed-meanwhile";
  const channel = await offerTurn(id);
  t.after(channel.close);
  const claim = { type: "TurnClaim", turnId: id, boxId: "box" } as const;
  await channel.send({ ...claim, takesSteers: true });
  const host = env.HOST.getByName(id);
  await host.holdAsk();
  const steering = steer(id, "use pnpm");
  await host.askStarted();
  await store(`UPDATE turn_records SET state = 'Offered' WHERE turn_id = '${id}'`);
  await channel.send(claim);
  await host.finishAsk();
  assert.deepEqual((await steering).sent, {
    kind: "Unsupported",
    detail: `turn ${id} runs in a box that takes no steer`,
  });
  assert.deepEqual(await steerStates(id), {});
});

test("the event that ends a turn counts the steers it missed, and a later confirmation changes nothing", async (t) => {
  const running = async (id: string): Promise<{ channel: Channel; unread: string }> => {
    const channel = await offerTurn(id);
    t.after(channel.close);
    await channel.send({ type: "TurnClaim", turnId: id, boxId: "box", takesSteers: true });
    await channel.send({ type: "TurnSteerDelivered", turnId: id, steerId: await steerIdOf(id, "read") });
    return { channel, unread: await steerIdOf(id, "unread") };
  };
  const completed = await running("missed-completed");
  const lines = [JSON.stringify({ type: "result", subtype: "success", is_error: false })];
  await completed.channel.send({ type: "TurnLines", turnId: "missed-completed", firstLineSeq: 1, lines });
  await completed.channel.send({ ...complete("missed-completed"), lastLineSeq: 1 });
  const request = await completed.channel.next("SnapshotRequest");
  assert.deepEqual((await steer("missed-completed", "too late")).sent, { kind: "NotRunning", state: "Running" });
  await answerSnapshot(request, completed.channel);

  const failed = await running("missed-failed");
  await failed.channel.send({
    type: "TurnFailed",
    turnId: "missed-failed",
    reason: "HarnessExited",
    detail: "crashed",
    failedAt,
  });

  const stopped = await running("missed-stopped");
  await stopSession("missed-stopped");

  for (const [turnId, { channel, unread }, event] of [
    ["missed-completed", completed, "TurnCompleted"],
    ["missed-failed", failed, "TurnFailed"],
    ["missed-stopped", stopped, "TurnFailed"],
  ] as const) {
    await channel.send({ type: "TurnSteerDelivered", turnId, steerId: unread });
    assert.deepEqual(await endEvent(turnId), { event, missed: 1 });
    assert.deepEqual(await steerStates(turnId), { read: "Delivered", unread: "TurnEnded" });
  }
});

test("a turn whose host went silent keeps its steers Pending and takes no new one", async () => {
  const id = "silent-steer";
  const channel = await offerTurn(id);
  await channel.send({ type: "TurnClaim", turnId: id, boxId: "box", takesSteers: true });
  await steerIdOf(id, "use pnpm");
  channel.close();
  await env.HOST.getByName(id).closeHandled();
  await pass(id, GRACE_MS);
  assert.deepEqual((await steer(id, "hurry")).sent, { kind: "NotRunning", state: "Unknown" });
  assert.deepEqual(await steerStates(id), { "use pnpm": "Pending" });
});

test("a host that went back below channel 63 gets no steer until it returns", async (t) => {
  const id = "rolled-back";
  const first = await offerTurn(id);
  await first.send({ type: "TurnClaim", turnId: id, boxId: "box", takesSteers: true });
  first.close();
  const older = await dial(id, first.received(), 62);
  const steerId = await steerIdOf(id, "use pnpm");
  const answered = older.beat({ sessionIds: [id], turnIds: [id] }).then(() => "no steer");
  assert.equal(await Promise.race([older.next("TurnSteer"), answered]), "no steer");
  older.close();
  const back = await dial(id, older.received());
  t.after(back.close);
  assert.equal((await back.next("TurnSteer")).steerId, steerId);
});

test("a steer sent while a Welcome or a claim sends the waiting ones again reaches the host after them", {
  timeout: 10_000,
}, async (t) => {
  for (const id of ["ordered-welcome", "ordered-claim"]) {
    const claim = { type: "TurnClaim", turnId: id, boxId: "box", takesSteers: true } as const;
    const host = env.HOST.getByName(id);
    let channel = await offerTurn(id);
    await channel.send(claim);
    channel.close();
    await host.closeHandled();
    const now = Date.now();
    await steer(id, "first", now);
    await steer(id, "second", now - 1);

    if (id === "ordered-claim") {
      await store(`UPDATE turn_records SET state = 'Offered' WHERE turn_id = '${id}'`);
      channel = await dial(id, channel.received());
    }
    await host.holdSteers();
    let claimed: Promise<void> | undefined;
    if (id === "ordered-claim") claimed = channel.send(claim);
    else channel = await dial(id, channel.received());
    t.after(channel.close);
    await host.steersStarted();
    await steer(id, "third", now);
    await host.finishSteers();
    await claimed;

    const arrived: string[] = [];
    while (arrived.length < 5) arrived.push((await channel.next("TurnSteer")).prompt);
    assert.deepEqual(arrived, ["first", "second", "third", "first", "second"], id);
  }
});
