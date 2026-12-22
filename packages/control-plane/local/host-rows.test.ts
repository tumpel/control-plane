import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestHarness, unstable_readConfig } from "wrangler";
import { type Channel, dial as dialHost } from "../../control-plane-test/test/channel.ts";
import { tenantApi } from "../src/tenant-api.ts";
import { emptySessionDetails, emptyTurnDetails } from "../src/tenant-records.ts";
import { chunkKey } from "../src/transcript.ts";

type HostStub = {
  closeHandled(): Promise<void>;
  pass(ms: number, hostId: string): Promise<number>;
  raiseWake(): Promise<void>;
  send(message: object): Promise<string>;
};
type LocalEnv = {
  DB: { prepare(query: string): { run(): Promise<unknown> } };
  STORE: { put(key: string, value: string): Promise<unknown> };
  HOST: { getByName(name: string): HostStub };
  TENANT: Parameters<typeof tenantApi>[0];
  TENANT_METRICS: { getByName(name: string): { recorded(count: number): Promise<unknown[]> } };
};

const GRACE_MS = 90_000;
const IDLE = { sessionIds: [], turnIds: [] };
const root = fileURLToPath(new URL("..", import.meta.url));
const harness = createTestHarness({
  root,
  workers: [
    {
      config: {
        ...unstable_readConfig({ config: `${root}/wrangler.jsonc` }),
        main: "local/clocked-worker.ts",
        triggers: { crons: [] },
      },
      vars: { DASHBOARD_ORIGIN: "http://dashboard.localhost" },
      secrets: {
        R2_ACCOUNT_ID: "account",
        R2_ACCESS_KEY_ID: "key",
        R2_SECRET_ACCESS_KEY: "secret",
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

const rowsIn = async (object: "HOST" | "TENANT", name: string, query: string): Promise<Record<string, unknown>> => {
  const [row] = await (await worker.getDurableObjectStorage(object, { name })).exec(query);
  return (row ?? {}) as Record<string, unknown>;
};

const rowsWritten = async (hostId: string, step: () => Promise<unknown>): Promise<number> => {
  const total = async (): Promise<number> =>
    Number((await rowsIn("HOST", hostId, "SELECT total_changes() AS written")).written);
  const start = await total();
  await step();
  return (await total()) - start;
};

const store = (statement: string): Promise<unknown> => rowsIn("TENANT", "tenant", statement);

const SESSION_DETAILS = JSON.stringify({
  ...emptySessionDetails,
  endpoint: "http://api.localhost",
  modelSource: "Call",
  boxRetention: "Auto",
});
const TURN_DETAILS = JSON.stringify({ ...emptyTurnDetails, model: "model", modelSource: "Call" });

const session = (sessionId: string, hostId: string, state: string): string =>
  `INSERT INTO session_records (session_id, is_open, state, entered_at, principal_id, persona_id, repository, harness, harness_version,
     model, host_id, box_id, box_memory_mib, box_disk_mib, last_turn_id, last_turn_state, last_turn_at, created_at, updated_at, details)
   VALUES ('${sessionId}', ${state === "Archived" ? 0 : 1}, '${state}', 1, 'principal', 'persona', 'https://github.com/a/b', 'ClaudeCode', '1',
     'model', '${hostId}', 'box', 4096, 20480, 'turn', 'Completed', 1, 1, 1, '${SESSION_DETAILS}')`;

const report = (hostId: string): Promise<Record<string, unknown>> =>
  rowsIn("TENANT", "tenant", `SELECT present, heard_at FROM host_reports WHERE host_id = '${hostId}'`);

const snapshotRequest = (snapshotId: string, boxId: string) => ({
  type: "SnapshotRequest",
  snapshotId,
  sessionId: "session",
  boxId,
  turnId: "turn",
  snapshotSeq: 1,
  storageKey: snapshotId,
  uploadUrl: `https://storage.localhost/${snapshotId}`,
  uploadExpiresAt: "2100-01-01T00:00:00.000Z",
  capture: "Work",
});

const pass = (hostId: string, ms: number): Promise<number> => env.HOST.getByName("clock").pass(ms, hostId);

const enrol = async (hostId: string): Promise<void> => {
  await env.DB.prepare(
    `INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at)
     VALUES ('${hostId}', 'tenant', '${hostId}', 'Enrolled', 'Amd64', 8, 68719476736, '${publicKey}', '1', 1, 1)`,
  ).run();
  await rowsIn(
    "HOST",
    hostId,
    `INSERT INTO host (host_id, public_key, revoked) VALUES ('${hostId}', '${publicKey}', 0)`,
  );
};

const dial = async (hostId: string, received = 0): Promise<Channel> => {
  const channel = dialHost({ origin, hostId, key: keys.privateKey, received });
  await channel.welcome;
  return channel;
};

before(async () => {
  origin = (await harness.listen()).url.href;
  await worker.applyD1Migrations("DB");
  env = (await worker.getEnv()) as LocalEnv;
  await env.DB.prepare(
    "INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('tenant', 't', 1, 1)",
  ).run();
});

after(() => harness.close());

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
  const order = await written(async () => {
    await host.send(snapshotRequest("snapshot", "box"));
    await next("SnapshotRequest");
  });
  const frame = await written(() => send({ type: "BoxGone", sessionId: "session", boxId: "box" }));
  assert.deepEqual(
    { hello, heartbeat, wake, message, acknowledgement, order, frame },
    { hello: 2, heartbeat: 0, wake: 0, message: 1, acknowledgement: 0, order: 1, frame: 0 },
  );
  close();
});

test("the host object names an acknowledged snapshot order until its box gets another order or a Welcome no longer carries it", async () => {
  await enrol("asked");
  const host = env.HOST.getByName("asked");
  const ledger = async (): Promise<{ asked: string[]; unacked: number }> => {
    const { asked, unacked } = await rowsIn("HOST", "asked", "SELECT asked, unacked FROM ledger");
    const orders: { snapshotId: string }[] = JSON.parse(String(asked));
    return { asked: orders.map(({ snapshotId }) => snapshotId), unacked: JSON.parse(String(unacked)).length };
  };
  const channel = await dial("asked");
  await host.send(snapshotRequest("first", "box-1"));
  await host.send(snapshotRequest("second", "box-2"));
  for (const snapshotId of ["first", "second"])
    assert.equal((await channel.next("SnapshotRequest")).snapshotId, snapshotId);
  await channel.beat(IDLE);
  await host.send({ type: "BoxDiscard", sessionId: "session", boxId: "box-0" });
  assert.deepEqual(await ledger(), { asked: ["first", "second"], unacked: 1 });
  await host.send({ type: "BoxDiscard", sessionId: "session", boxId: "box-1" });
  await channel.next("BoxDiscard");
  await channel.next("BoxDiscard");
  await channel.beat(IDLE);
  await host.send({ type: "TurnCancel", turnId: "turn" });
  assert.deepEqual(await ledger(), { asked: ["second"], unacked: 1 });
  channel.close();

  const again = await dial("asked", channel.received());
  assert.deepEqual((await ledger()).asked, []);
  again.close();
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
  const printed = JSON.stringify({ ...JSON.parse(TURN_DETAILS), result: "Success" });
  const handover = { hostId: "results", variableNames: ["GITHUB_TOKEN", "ANTHROPIC_API_KEY"], createdAt: 1 };
  const handovers = [{ ...handover, credentialHandoverId: "handover", repositoryCredentialSource: "None" }];
  const priced = JSON.stringify({ ...JSON.parse(TURN_DETAILS), handovers });
  for (const [turnId, details] of Object.entries({ copied: printed, sent: priced, crossed: priced })) {
    await store(session(turnId, "results", "Running"));
    await store(
      `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
       VALUES ('${turnId}', '${turnId}', 1, 'Running', 'Working', 1, 'results', 'box', 1, 1, 'prompt', '${details}')`,
    );
    await store(
      `UPDATE session_records SET last_turn_id = '${turnId}', last_turn_state = 'Open',
         details = json_set(details, '$.newestTurnId', '${turnId}', '$.openTurnIds', json_array('${turnId}'))
       WHERE session_id = '${turnId}'`,
    );
  }
  await env.STORE.put(chunkKey("tenant", "crossed", "crossed", 1, 1), "stored without a cost");
  const { send, next, close } = await dial("results");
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
    const { key } = await rowsIn(
      "TENANT",
      "tenant",
      `SELECT json_extract(details, '$.snapshotRequests[0].storageKey') AS key FROM turn_records WHERE turn_id = '${turnId}'`,
    );
    await env.STORE.put(String(key), "snapshot");
    await send({ type: "SnapshotDone", snapshotId: request.snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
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
  for (let second = 10; second < 600; second += 10) {
    await pass("lost", 10_000);
    const rows = await rowsWritten("lost", () => beat(IDLE));
    if (rows > 0) moves.push({ second, rows });
  }
  assert.deepEqual(
    moves,
    [100, 200, 300, 400, 500].map((second) => ({ second, rows: 2 })),
  );

  await worker.evictDurableObject("HOST", { name: "lost", webSockets: "close" });
  await pass("lost", GRACE_MS - 1);
  assert.equal((await report("lost")).present, 1);
  await pass("lost", 1);
  assert.deepEqual(await report("lost"), { present: 0, heard_at: start + 500_000 });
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
