import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CloseCode, ConnectorAccessTokenSchema, GitHubAccessTokenSchema } from "@tumpel/schemas";
import { createTestHarness, unstable_readConfig } from "wrangler";
import { type Channel, dial as dialHost, type HostMessage } from "../../control-plane-test/test/channel.ts";
import { TURN_TOKEN_PURPOSE, turnToken } from "../src/connector-oauth.ts";
import { convertManifest } from "../src/github.ts";
import { storeApp } from "../src/github-store.ts";
import { turnSnapshotIdOf } from "../src/id.ts";
import { keyStoreOf } from "../src/key-store.ts";
import { baseHoldKey } from "../src/release-prune.ts";
import { tenantApi } from "../src/tenant-api.ts";
import { emptySessionDetails, emptyTurnDetails, type SnapshotRequest } from "../src/tenant-records.ts";
import { chunkKey } from "../src/transcript.ts";
import { listenGitHubStub } from "./github-stub.ts";

type HostStub = {
  closeHandled(): Promise<void>;
  pass(ms: number, hostId: string): Promise<number>;
  raiseWake(): Promise<void>;
  send(message: object): Promise<string>;
  askSnapshot(order: object, request: SnapshotRequest): Promise<string>;
  askedSnapshots(): Promise<SnapshotRequest[]>;
  restart(): Promise<void>;
  refuseAsk(): Promise<void>;
  holdAsk(): Promise<void>;
  askStarted(): Promise<void>;
  finishAsk(): Promise<void>;
  refuseCancel(): Promise<void>;
  holdSteers(): Promise<void>;
  steersStarted(): Promise<void>;
  finishSteers(): Promise<void>;
  cancelRefused(): Promise<void>;
};
type LocalEnv = {
  DB: { prepare(query: string): { run(): Promise<unknown> } };
  STORE: { put(key: string, value: string): Promise<unknown>; head(key: string): Promise<unknown> };
  RELEASES: { put(key: string, value: string): Promise<unknown>; head(key: string): Promise<unknown> };
  HOST: { getByName(name: string): HostStub };
  TENANT: {
    getByName(name: string): ReturnType<Parameters<typeof tenantApi>[0]["getByName"]> & {
      restart(): Promise<void>;
      refuseBucket(name: "STORE" | "RELEASES", operation: "list" | "delete"): Promise<void>;
      deleteSnapshot(message: { tenantId: string; storageKey: string }): Promise<void>;
    };
  };
  TENANT_METRICS: { getByName(name: string): { recorded(count: number): Promise<unknown[]> } };
};

const GRACE_MS = 90_000;
const IDLE = { sessionIds: [], turnIds: [] };
const root = fileURLToPath(new URL("..", import.meta.url));
const gitHub = await listenGitHubStub();
const SECRETS_KEK = randomBytes(32).toString("base64");
const harness = createTestHarness({
  root,
  workers: [
    {
      config: {
        ...unstable_readConfig({ config: `${root}/wrangler.jsonc` }),
        main: "local/clocked-worker.ts",
        triggers: { crons: [] },
      },
      vars: { DASHBOARD_ORIGIN: "http://dashboard.localhost", GITHUB_API_ORIGIN: gitHub.origin },
      secrets: {
        R2_ACCOUNT_ID: "account",
        R2_ACCESS_KEY_ID: "key",
        R2_SECRET_ACCESS_KEY: "secret",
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

const rowsIn = async (object: "HOST" | "TENANT", name: string, query: string): Promise<Record<string, unknown>> => {
  const [row] = await (await worker.getDurableObjectStorage(object, { name })).exec(query);
  return (row ?? {}) as Record<string, unknown>;
};

const rowsWritten = async (
  name: string,
  step: () => Promise<unknown>,
  object: "HOST" | "TENANT" = "HOST",
): Promise<number> => {
  const total = async (): Promise<number> =>
    Number((await rowsIn(object, name, "SELECT total_changes() AS written")).written);
  const start = await total();
  await step();
  return (await total()) - start;
};

const rowsAt = async (hostId: string, step: () => Promise<unknown>): Promise<{ tenant: number; host: number }> => {
  let host = 0;
  const tenant = await rowsWritten(
    "tenant",
    async () => {
      host = await rowsWritten(hostId, step);
    },
    "TENANT",
  );
  return { tenant, host };
};

const store = (statement: string): Promise<unknown> => rowsIn("TENANT", "tenant", statement);

const SESSION_DETAILS = JSON.stringify({
  ...emptySessionDetails,
  endpoint: "http://api.localhost",
  modelSource: "Call",
  boxRetention: "Auto",
});
const TURN_DETAILS = JSON.stringify({ ...emptyTurnDetails, model: "model", modelSource: "Call" });

const session = (sessionId: string, hostId: string, state: string, openTurnId?: string): string => {
  const details =
    openTurnId === undefined
      ? SESSION_DETAILS
      : JSON.stringify({ ...JSON.parse(SESSION_DETAILS), newestTurnId: openTurnId, openTurnIds: [openTurnId] });
  return `INSERT INTO session_records (session_id, is_open, state, entered_at, principal_id, persona_id, repository, harness, harness_version,
     model, host_id, box_id, box_memory_mib, box_disk_mib, last_turn_id, last_turn_state, last_turn_at, created_at, updated_at, details)
   VALUES ('${sessionId}', ${state === "Archived" ? 0 : 1}, '${state}', 1, 'principal', 'persona', 'https://github.com/a/b', 'ClaudeCode', '1',
     'model', '${hostId}', 'box', 4096, 20480, '${openTurnId ?? "turn"}', '${openTurnId === undefined ? "Completed" : "Open"}', 1, 1, 1, '${details}')`;
};

const runTurn = async (turnId: string, hostId: string, details: object = {}): Promise<void> => {
  await store(session(turnId, hostId, "Running", turnId));
  await store(
    `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
     VALUES ('${turnId}', '${turnId}', 1, 'Running', 'Working', 1, '${hostId}', 'box', 1, 1, 'prompt',
       '${JSON.stringify({ ...JSON.parse(TURN_DETAILS), ...details })}')`,
  );
};

const SNAPSHOT_DEADLINE_MS = 900_000;
const failedAt = "2100-01-01T00:00:00Z";

const askSnapshot = async (id: string, channel: Channel): Promise<SnapshotRequest> => {
  const snapshotId = turnSnapshotIdOf(id);
  const request = {
    snapshotId,
    sessionId: id,
    turnId: id,
    boxId: "box",
    snapshotSeq: 1,
    storageKey: `tenant/${id}/work/00000001-${snapshotId}`,
    createdAt: await pass(id, 0),
  };
  const { createdAt, ...asked } = request;
  const uploadExpiresAt = new Date(createdAt + SNAPSHOT_DEADLINE_MS).toISOString();
  const order = { type: "SnapshotRequest", ...asked, uploadUrl: "http://store", uploadExpiresAt, capture: "Work" };
  assert.equal(await env.HOST.getByName(id).askSnapshot(order, request), "Sent");
  assert.equal((await channel.next("SnapshotRequest")).snapshotId, snapshotId);
  return request;
};

const complete = (turnId: string): Extract<HostMessage, { type: "TurnComplete" }> => ({
  type: "TurnComplete",
  turnId,
  lastLineSeq: 0,
  completedAt: new Date().toISOString(),
});

const runFinished = async (id: string): Promise<Channel> => {
  await enrol(id);
  await runTurn(id, id, { result: "Success" });
  const channel = await dial(id);
  await channel.beat({ sessionIds: [id], turnIds: [id] });
  return channel;
};

const resent = async (id: string, first: Channel): Promise<Channel> => {
  assert.equal((await first.closed).code, CloseCode.StoreFailed);
  assert.equal((await turnRow(id)).state, "Running");
  const second = await dial(id, first.received());
  await Promise.all(first.unacked().map(second.send));
  return second;
};

const answerSnapshot = async (
  { snapshotId, storageKey }: Pick<SnapshotRequest, "snapshotId" | "storageKey">,
  channel: Channel,
): Promise<void> => {
  await env.STORE.put(storageKey, "snapshot");
  await channel.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
};

const restart = (object: "HOST" | "TENANT", name: string): Promise<void> =>
  assert.rejects(env[object].getByName(name).restart());

const turnRow = (turnId: string): Promise<Record<string, unknown>> =>
  rowsIn("TENANT", "tenant", `SELECT * FROM turn_records WHERE turn_id = '${turnId}'`);

const ended = async (turnId: string): Promise<Record<string, unknown>> => {
  const { state, details } = await turnRow(turnId);
  const { failure } = JSON.parse(String(details));
  const { stored, failed } = await rowsIn(
    "TENANT",
    "tenant",
    `SELECT json_array_length(details, '$.snapshots') AS stored, json_array_length(details, '$.snapshotFailures') AS failed
     FROM session_records WHERE session_id = '${turnId}'`,
  );
  return { state, reason: failure?.reason, stored, failed };
};

const stopSession = (sessionId: string): Promise<unknown> =>
  tenantApi(env.TENANT, "tenant").call("stopSession", {
    tenantId: "tenant",
    sessionId,
    cancelledBy: "a person",
    now: Date.now(),
  });

const archiveAndDelete = async (sessionId: string): Promise<void> => {
  await store("CREATE TABLE queued_deletions (storage_key TEXT NOT NULL)");
  await store(`CREATE TRIGGER queued_deletion AFTER INSERT ON snapshot_deletions
    BEGIN INSERT INTO queued_deletions VALUES (NEW.storage_key); END`);
  const input = { tenantId: "tenant", sessionId, now: Date.now() };
  const { archived } = await tenantApi(env.TENANT, "tenant").call("archiveSession", input);
  assert.equal(archived.kind, "Archived");
  const { keys } = await rowsIn(
    "TENANT",
    "tenant",
    "SELECT json_group_array(storage_key) AS keys FROM queued_deletions",
  );
  await store("DROP TRIGGER queued_deletion");
  await store("DROP TABLE queued_deletions");
  for (const storageKey of JSON.parse(String(keys)))
    await env.TENANT.getByName("tenant").deleteSnapshot({ tenantId: "tenant", storageKey });
};

const report = (hostId: string): Promise<Record<string, unknown>> =>
  rowsIn("TENANT", "tenant", `SELECT present, heard_at FROM host_reports WHERE host_id = '${hostId}'`);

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

const rate = (perMinute: number, burst: number) => ({ soft: { perMinute, burst }, hard: { perMinute, burst } });

const ownLimits = (tenantId: string, own: object): Promise<unknown> =>
  env.DB.prepare(
    `INSERT INTO tenant_limit_overrides (tenant_id, overrides, updated_at) VALUES ('${tenantId}', '${JSON.stringify(own)}', 1)`,
  ).run();

const dial = async (hostId: string, received = 0, protocolVersion?: number): Promise<Channel> => {
  const channel = dialHost({ origin, hostId, key: keys.privateKey, received, protocolVersion });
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

test("a host that reconnects during a snapshot it acknowledged gets the same order after the host object restarts", async (t) => {
  await enrol("again");
  await runTurn("again", "again", { result: "Success" });
  const first = await dial("again");
  const request = await askSnapshot("again", first);
  await first.beat({ sessionIds: ["again"], turnIds: ["again"] });
  await restart("HOST", "again");
  assert.deepEqual(await env.HOST.getByName("again").askedSnapshots(), [request]);

  await pass("again", 60_000);
  const second = await dial("again", first.received());
  t.after(second.close);
  const { snapshotId, storageKey, uploadExpiresAt } = await second.next("SnapshotRequest");
  assert.deepEqual(
    { snapshotId, storageKey, uploadExpiresAt },
    {
      snapshotId: request.snapshotId,
      storageKey: request.storageKey,
      uploadExpiresAt: new Date(request.createdAt + SNAPSHOT_DEADLINE_MS).toISOString(),
    },
  );
  await answerSnapshot(request, second);
  assert.deepEqual(await ended("again"), { state: "Completed", reason: undefined, stored: 1, failed: 0 });
});

test("a finished turn writes one host row for its snapshot order and no tenant row until the snapshot is stored", async (t) => {
  const channel = await runFinished("ordered");
  t.after(channel.close);
  assert.deepEqual(await rowsAt("ordered", () => channel.send(complete("ordered"))), { tenant: 0, host: 1 });
  const order = await channel.next("SnapshotRequest");
  assert.deepEqual(await rowsAt("ordered", () => answerSnapshot(order, channel)), { tenant: 3, host: 0 });
  assert.deepEqual(await ended("ordered"), { state: "Completed", reason: undefined, stored: 1, failed: 0 });
});

test("a repeated TurnComplete changes nothing about the snapshot order that is out", async (t) => {
  const channel = await runFinished("repeated");
  t.after(channel.close);
  const host = env.HOST.getByName("repeated");
  await channel.send(complete("repeated"));
  const order = await channel.next("SnapshotRequest");
  const asked = await host.askedSnapshots();
  const received = channel.received();
  await pass("repeated", 60_000);
  await channel.beat({ sessionIds: ["repeated"], turnIds: ["repeated"] });
  assert.deepEqual(await rowsAt("repeated", () => channel.send(complete("repeated"))), { tenant: 0, host: 0 });
  assert.equal(channel.received(), received);
  assert.deepEqual(await host.askedSnapshots(), asked);
  await answerSnapshot(order, channel);
  assert.deepEqual(await ended("repeated"), { state: "Completed", reason: undefined, stored: 1, failed: 0 });
});

test("a snapshot order that the host object refused stays on the turn, and the next Hello sends it", async (t) => {
  const first = await runFinished("unsent");
  await env.HOST.getByName("unsent").refuseAsk();
  await assert.rejects(first.send(complete("unsent")));
  const [held] = JSON.parse(String((await turnRow("unsent")).details)).snapshotRequests;
  assert.equal(held.snapshotId, turnSnapshotIdOf("unsent"));

  const second = await dial("unsent", first.received());
  t.after(second.close);
  const order = await second.next("SnapshotRequest");
  assert.equal(order.snapshotId, held.snapshotId);
  await answerSnapshot(order, second);
  assert.deepEqual(await ended("unsent"), { state: "Completed", reason: undefined, stored: 1, failed: 0 });
});

test("a TurnComplete that the host object never acknowledged before its restart gives the same order with the first deadline", async (t) => {
  const first = await runFinished("unacknowledged");
  const host = env.HOST.getByName("unacknowledged");
  await host.holdAsk();
  void first.send(complete("unacknowledged"));
  await host.askStarted();
  const order = await first.next("SnapshotRequest");
  await restart("HOST", "unacknowledged");

  await pass("unacknowledged", 60_000);
  const second = await dial("unacknowledged", first.received());
  t.after(second.close);
  await Promise.all(first.unacked().map(second.send));
  const { snapshotId, storageKey, uploadExpiresAt } = await second.next("SnapshotRequest");
  assert.deepEqual(
    { snapshotId, storageKey, uploadExpiresAt },
    { snapshotId: order.snapshotId, storageKey: order.storageKey, uploadExpiresAt: order.uploadExpiresAt },
  );
  await answerSnapshot(order, second);
  assert.deepEqual(await ended("unacknowledged"), { state: "Completed", reason: undefined, stored: 1, failed: 0 });
});

test("a turn that completes while a person stops its session gives the host one snapshot id, and the snapshot is stored", async (t) => {
  const channel = await runFinished("crossed-end");
  t.after(channel.close);
  const host = env.HOST.getByName("crossed-end");
  await host.holdAsk();
  const stopped = stopSession("crossed-end");
  await host.askStarted();
  await channel.send(complete("crossed-end"));
  const order = await channel.next("SnapshotRequest");
  await channel.beat({ sessionIds: ["crossed-end"], turnIds: ["crossed-end"] });
  await host.finishAsk();
  await stopped;
  assert.equal((await channel.next("SnapshotRequest")).snapshotId, order.snapshotId);
  await answerSnapshot(order, channel);
  assert.equal((await channel.next("BoxTeardown")).sessionId, "crossed-end");
  assert.deepEqual(await ended("crossed-end"), { state: "Failed", reason: "Cancelled", stored: 1, failed: 0 });
});

test("a completed turn that its host then reports failed ends SnapshotNotStored when the host object restarts in between", async (t) => {
  const first = await runFinished("crashed");
  await first.send(complete("crashed"));
  const order = await first.next("SnapshotRequest");
  const host = env.HOST.getByName("crashed");
  await host.holdAsk();
  void first.send({ type: "TurnFailed", turnId: "crashed", reason: "HarnessExited", detail: "crashed", failedAt });
  await host.askStarted();
  await restart("HOST", "crashed");

  const second = await dial("crashed", first.received());
  t.after(second.close);
  await Promise.all(first.unacked().map(second.send));
  assert.deepEqual(await ended("crashed"), { state: "Failed", reason: "SnapshotNotStored", stored: 0, failed: 0 });
  await answerSnapshot(order, second);
  assert.equal((await ended("crashed")).stored, 1);
});

test("a completed turn that its host then reports failed keeps its snapshot when the host object cannot be asked", async (t) => {
  const first = await runFinished("unread");
  await first.send(complete("unread"));
  const order = await first.next("SnapshotRequest");
  await env.HOST.getByName("unread").refuseAsk();
  void first.send({ type: "TurnFailed", turnId: "unread", reason: "HarnessExited", detail: "crashed", failedAt });
  const second = await resent("unread", first);
  t.after(second.close);
  assert.deepEqual(await ended("unread"), { state: "Failed", reason: "SnapshotNotStored", stored: 0, failed: 0 });
  await answerSnapshot(order, second);
  assert.equal((await ended("unread")).stored, 1);
});

test("a stored snapshot completes its turn when the host object cannot be asked at first", async (t) => {
  const first = await runFinished("unmatched");
  await first.send(complete("unmatched"));
  const order = await first.next("SnapshotRequest");
  await env.HOST.getByName("unmatched").refuseAsk();
  void answerSnapshot(order, first);
  const second = await resent("unmatched", first);
  t.after(second.close);
  assert.deepEqual(await ended("unmatched"), { state: "Completed", reason: undefined, stored: 1, failed: 0 });
});

test("a repeated TurnFailed of an ended turn leaves the order of the running turn with the host object", async (t) => {
  const channel = await runFinished("current");
  t.after(channel.close);
  await store(
    `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
     VALUES ('earlier', 'current', 0, 'Failed', 'Ended', 1, 'current', 'box', 0, 0, 'prompt', '${TURN_DETAILS}')`,
  );
  await channel.send(complete("current"));
  const order = await channel.next("SnapshotRequest");
  const failed = {
    type: "TurnFailed",
    turnId: "earlier",
    reason: "HarnessExited",
    detail: "crashed",
    failedAt,
  } as const;
  assert.deepEqual(await rowsAt("current", () => channel.send(failed)), { tenant: 0, host: 0 });
  await answerSnapshot(order, channel);
  assert.deepEqual(await ended("current"), { state: "Completed", reason: undefined, stored: 1, failed: 0 });
});

test("a turn that completes with a warning still shows it", async (t) => {
  const channel = await runFinished("warned");
  t.after(channel.close);
  await channel.send({ ...complete("warned"), warning: "the connector is not connected" });
  await answerSnapshot(await channel.next("SnapshotRequest"), channel);
  const { turn } = await tenantApi(env.TENANT, "tenant").call("getTurn", { tenantId: "tenant", turnId: "warned" });
  assert.deepEqual(
    [turn?.state, turn?.state === "Completed" ? turn.warning : undefined],
    ["Completed", "the connector is not connected"],
  );
});

for (const [ending, end] of Object.entries<(channel: Channel, request: SnapshotRequest) => Promise<void>>({
  "a heartbeat without its box": (channel) => channel.beat(IDLE),
  "a BoxGone": (channel, { sessionId, boxId }) => channel.send({ type: "BoxGone", sessionId, boxId }),
  "a SnapshotFailed": (channel, { snapshotId }) =>
    channel.send({ type: "SnapshotFailed", snapshotId, reason: "SnapshotUnwritable", detail: "failed", failedAt }),
})) {
  test(`a turn ends SnapshotNotStored when ${ending} follows a snapshot order that only the host object holds`, async (t) => {
    const id = ending.replaceAll(" ", "-");
    await enrol(id);
    await runTurn(id, id);
    const channel = await dial(id);
    t.after(channel.close);
    await end(channel, await askSnapshot(id, channel));
    assert.deepEqual(await ended(id), { state: "Failed", reason: "SnapshotNotStored", stored: 0, failed: 1 });
  });
}

test("a running turn that its host does not name ends HostDropped when no order is out, or when its snapshot already failed", async (t) => {
  for (const id of ["unasked", "answered"]) {
    await enrol(id);
    await runTurn(id, id);
    const channel = await dial(id);
    t.after(channel.close);
    await channel.beat({ sessionIds: [id], turnIds: [id] });
    if (id === "answered") {
      const { sessionId, createdAt, ...asked } = await askSnapshot(id, channel);
      const failure = { ...asked, reason: "SnapshotUnwritable", detail: "failed", failedAt, createdAt };
      await store(
        `UPDATE session_records SET details = json_set(details, '$.snapshotFailures', json('${JSON.stringify([failure])}'))
         WHERE session_id = '${sessionId}'`,
      );
      await restart("TENANT", "tenant");
    }
    await channel.beat({ sessionIds: [id], turnIds: [] });
    assert.deepEqual(await ended(id), {
      state: "Failed",
      reason: "HostDropped",
      stored: 0,
      failed: id === "answered" ? 1 : 0,
    });
  }
});

test("a session stopped during a snapshot after a tenant restart stores the snapshot and then tears its box down", async (t) => {
  await enrol("stopped");
  await runTurn("stopped", "stopped");
  const channel = await dial("stopped");
  t.after(channel.close);
  const request = await askSnapshot("stopped", channel);
  await restart("TENANT", "tenant");
  await stopSession("stopped");
  const { sessionId: _session, turnId: _turn, ...held } = request;
  assert.deepEqual(JSON.parse(String((await turnRow("stopped")).details)).snapshotRequests, [held]);

  await answerSnapshot(request, channel);
  assert.equal((await channel.next("BoxTeardown")).sessionId, "stopped");
  assert.deepEqual(await ended("stopped"), { state: "Failed", reason: "SnapshotNotStored", stored: 1, failed: 0 });
});

test("an eviction and a stop that could not ask the host object change nothing, and the next stop tears the box down", async (t) => {
  await enrol("refused");
  await runTurn("refused", "refused");
  await store(
    `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
     VALUES ('queued', 'refused', 1, 'Offered', 'Waiting', 1, 'refused', 'box', 2, 2, 'prompt',
       json_set('${TURN_DETAILS}', '$.previousTurnId', 'refused'))`,
  );
  await store(
    `UPDATE session_records SET last_turn_id = 'queued',
       details = json_set(details, '$.newestTurnId', 'queued', '$.openTurnIds', json_array('refused', 'queued'))
     WHERE session_id = 'refused'`,
  );
  const states = async (): Promise<unknown[]> => [(await turnRow("refused")).state, (await turnRow("queued")).state];
  const channel = await dial("refused");
  t.after(channel.close);
  const request = await askSnapshot("refused", channel);
  const host = env.HOST.getByName("refused");
  await host.refuseAsk();
  channel.beat({ sessionIds: ["refused"], turnIds: ["refused"] }, 1);
  await host.askStarted();
  await host.refuseAsk();
  await assert.rejects(stopSession("refused"));
  assert.deepEqual(await states(), ["Running", "Offered"]);

  await stopSession("refused");
  assert.deepEqual(await states(), ["Failed", "Failed"]);
  await answerSnapshot(request, channel);
  assert.equal((await channel.next("BoxTeardown")).sessionId, "refused");
});

for (const [ending, end] of Object.entries<(id: string, channel: Channel) => unknown>({
  stop: (id) => assert.rejects(stopSession(id)),
  eviction: (id, channel) => void channel.beat({ sessionIds: [id], turnIds: [id] }, 1),
})) {
  test(`a stop sends the cancel that an earlier ${ending} could not send, and the session reaches Stopped`, {
    timeout: 10_000,
  }, async (t) => {
    const id = `uncancelled-${ending}`;
    await enrol(id);
    await runTurn(id, id);
    const channel = await dial(id);
    t.after(channel.close);
    const host = env.HOST.getByName(id);
    await host.refuseCancel();
    await end(id, channel);
    await host.cancelRefused();

    await stopSession(id);
    assert.equal((await channel.next("TurnCancel")).turnId, id);
    await channel.send({ type: "TurnFailed", turnId: id, reason: "Cancelled", detail: "cancelled", failedAt });
    await answerSnapshot(await channel.next("SnapshotRequest"), channel);
    assert.equal((await channel.next("BoxTeardown")).sessionId, id);
    await channel.send({ type: "BoxGone", sessionId: id, boxId: "box" });
    const { state } = await rowsIn("TENANT", "tenant", `SELECT state FROM session_records WHERE session_id = '${id}'`);
    assert.equal(state, "Stopped");
  });
}

const runBuild = async (id: string): Promise<Channel> => {
  await enrol(id);
  await runTurn(id, id, { result: "Success" });
  await store(`UPDATE session_records SET persona_id = '${id}', model = 'prebuild' WHERE session_id = '${id}'`);
  await store(`UPDATE turn_records SET details = json_set(details, '$.model', 'prebuild') WHERE turn_id = '${id}'`);
  await store(
    `INSERT INTO prebuild_configurations (prebuild_configuration_id, repository, branch, automatic_builds,
       rebuild_on_base_image_change, state, failed_builds, principal_id, onboarded_at, created_at, updated_at)
     VALUES ('${id}', 'https://github.com/a/${id}', 'main', 1, 1, 'Active', 0, 'principal', '${failedAt}', 1, 1)`,
  );
  await store(
    `INSERT INTO prebuild_records VALUES ('${id}', '${id}', '${id}', 'main', '${"c".repeat(40)}', '${"d".repeat(64)}',
       '${"b".repeat(64)}', 'Building', '{"kind":"Person","principalId":"principal"}', '${failedAt}', 1, 1, '{}')`,
  );
  return dial(id);
};

const setStatus = async (id: string, status: "Active" | "Inactive"): Promise<unknown> =>
  tenantApi(env.TENANT, "tenant").call("setPrebuildConfigurationStatus", {
    tenantId: "tenant",
    prebuildConfigurationId: id,
    status,
    principalId: "principal",
    now: await pass(id, 0),
  });

const deleteConfiguration = (id: string): Promise<{ deleted: boolean }> =>
  tenantApi(env.TENANT, "tenant").call("deletePrebuildConfiguration", {
    tenantId: "tenant",
    prebuildConfigurationId: id,
    now: Date.now(),
  });

const prebuildState = (id: string): Promise<Record<string, unknown>> =>
  rowsIn(
    "TENANT",
    "tenant",
    `SELECT (SELECT state FROM prebuild_configurations WHERE prebuild_configuration_id = '${id}') AS configuration,
       (SELECT count(*) FROM prebuild_records WHERE session_id = '${id}') AS builds,
       (SELECT count(*) FROM prebuild_key_reads WHERE prebuild_configuration_id = '${id}') AS reads,
       (SELECT count(*) FROM event_pages JOIN json_each(event_pages.events) AS entry
          WHERE json_extract(entry.value, '$.payload.event') LIKE 'Prebuild%') AS events`,
  );

const refuseTeardown = async (id: string, channel: Channel): Promise<void> => {
  const { boxId } = await channel.next("BoxTeardown");
  await channel.send({
    type: "BoxTeardownFailed",
    sessionId: id,
    boxId,
    reason: "BoxNotStopped",
    detail: "stuck",
    failedAt,
  });
};

const confirmTeardown = async (id: string, channel: Channel): Promise<void> => {
  const { boxId } = await channel.next("BoxTeardown");
  await channel.send({ type: "BoxGone", sessionId: id, boxId });
};

const stopHarness = async (id: string, channel: Channel): Promise<void> => {
  assert.equal((await channel.next("TurnCancel")).turnId, id);
  await channel.send({ type: "TurnFailed", turnId: id, reason: "Cancelled", detail: "cancelled", failedAt });
  const request = await channel.next("SnapshotRequest");
  assert.equal(request.capture, "Work");
  await answerSnapshot(request, channel);
};

for (const [failing, refuse] of Object.entries<(id: string) => Promise<void>>({
  question: (id) => env.HOST.getByName(id).refuseAsk(),
  transcript: () => env.TENANT.getByName("tenant").refuseBucket("STORE", "list"),
  cancel: (id) => env.HOST.getByName(id).refuseCancel(),
})) {
  for (const [action, act, configuration, reads] of [
    ["pause", (id: string) => setStatus(id, "Inactive"), "Inactive", 0],
    ["activate", (id: string) => setStatus(id, "Active"), "Active", 1],
    ["delete", deleteConfiguration, null, 0],
  ] as const) {
    test(`the next ${action} stops a build whose stop failed at the ${failing}, and the build never counts as failed`, {
      timeout: 10_000,
    }, async (t) => {
      const id = `${failing}-${action}`;
      const channel = await runBuild(id);
      t.after(channel.close);
      await refuse(id);
      await assert.rejects(action === "delete" ? deleteConfiguration(id) : setStatus(id, "Inactive"));
      assert.deepEqual(await prebuildState(id), { configuration: "Inactive", builds: 0, reads: 0, events: 0 });

      await act(id);
      assert.deepEqual(await prebuildState(id), { configuration, builds: 0, reads, events: 0 });
      await stopHarness(id, channel);
      await confirmTeardown(id, channel);
      await deleteConfiguration(id);
    });
  }
}

test("a build that finishes after a failed pause publishes nothing, and the next pause tears its box down", async (t) => {
  const id = "finished-build";
  const channel = await runBuild(id);
  t.after(channel.close);
  await env.HOST.getByName(id).refuseAsk();
  await assert.rejects(setStatus(id, "Inactive"));
  await channel.send(complete(id));
  await answerSnapshot(await channel.next("SnapshotRequest"), channel);
  assert.deepEqual(await prebuildState(id), { configuration: "Inactive", builds: 0, reads: 0, events: 0 });

  await setStatus(id, "Inactive");
  assert.equal((await channel.next("BoxTeardown")).sessionId, id);
  assert.deepEqual(await prebuildState(id), { configuration: "Inactive", builds: 0, reads: 0, events: 0 });
  await deleteConfiguration(id);
});

test("a host that reconnects with the box of a stored layer tears it down after its configuration was deleted", async (t) => {
  const id = "stored-layer";
  const first = await runBuild(id);
  await first.send(complete(id));
  await answerSnapshot(await first.next("SnapshotRequest"), first);
  await first.next("BoxTeardown");
  await first.beat({ sessionIds: [id], turnIds: [] });
  first.close();
  assert.deepEqual(await deleteConfiguration(id), { deleted: true });

  const second = await dial(id, first.received());
  t.after(second.close);
  await second.beat({ sessionIds: [id], turnIds: [] });
  await confirmTeardown(id, second);
});

test("a setup session that an older release asked for its layer twice stops when its host reconnects, and keeps the layer", {
  timeout: 10_000,
}, async (t) => {
  const id = "asked-twice";
  const first = await runBuild(id);
  await first.send(complete(id));
  const { type: _type, sessionId: _session, turnId: _turn, ...order } = await first.next("SnapshotRequest");
  await answerSnapshot(order, first);
  await first.next("BoxTeardown");
  await first.beat({ sessionIds: [id], turnIds: [] });
  first.close();
  const { snapshotId, boxId, snapshotSeq, storageKey } = order;
  const repeated = JSON.stringify([{ snapshotId, boxId, snapshotSeq, storageKey, createdAt: 1 }]);
  await store(
    `UPDATE turn_records SET is_open = 1, details = json_set(details, '$.snapshotRequests', json('${repeated}')) WHERE turn_id = '${id}'`,
  );
  await store(
    `UPDATE session_records SET details = json_set(details, '$.openTurnIds', json_array('${id}')) WHERE session_id = '${id}'`,
  );
  await restart("TENANT", "tenant");

  const second = await dial(id, first.received());
  t.after(second.close);
  await confirmTeardown(id, second);
  const { state } = await rowsIn("TENANT", "tenant", `SELECT state FROM session_records WHERE session_id = '${id}'`);
  assert.equal(state, "Stopped");
  await archiveAndDelete(id);
  assert.ok(await env.STORE.head(storageKey));
  await deleteConfiguration(id);
});

test("a layer that an older stop recorded as a failed snapshot outlives the snapshot of a later turn and the archive", async (t) => {
  const id = "given-up";
  const channel = await runBuild(id);
  t.after(channel.close);
  await channel.send(complete(id));
  const { snapshotId, boxId, snapshotSeq, storageKey } = await channel.next("SnapshotRequest");
  await answerSnapshot({ snapshotId, storageKey }, channel);
  await confirmTeardown(id, channel);
  const failure = { snapshotId, turnId: id, boxId, snapshotSeq, storageKey, reason: "NotAnswered", detail: "gave up" };
  await store(
    `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
     VALUES ('later', '${id}', 1, 'Running', 'Working', 1, '${id}', 'box', 2, 2, 'prompt',
       json_set('${TURN_DETAILS}', '$.previousTurnId', '${id}', '$.result', 'Success'))`,
  );
  await store(
    `UPDATE session_records SET state = 'Running', last_turn_id = 'later', last_turn_state = 'Open',
       details = json_set(details, '$.newestTurnId', 'later', '$.openTurnIds', json_array('later'),
         '$.snapshotFailures', json('${JSON.stringify([{ ...failure, failedAt, createdAt: 1 }])}'))
     WHERE session_id = '${id}'`,
  );
  await restart("TENANT", "tenant");

  await channel.send(complete("later"));
  const next = await channel.next("SnapshotRequest");
  assert.equal(next.snapshotSeq, 2);
  await answerSnapshot(next, channel);
  assert.ok(await env.STORE.head(storageKey));
  await archiveAndDelete(id);
  assert.ok(await env.STORE.head(storageKey));
  assert.equal(await env.STORE.head(next.storageKey), null);
  await deleteConfiguration(id);
});

test("a setup session with a stored layer reads Stopped when its host is revoked before the box is gone", async (t) => {
  const id = "revoked-build";
  const channel = await runBuild(id);
  t.after(channel.close);
  await channel.send(complete(id));
  await answerSnapshot(await channel.next("SnapshotRequest"), channel);
  await channel.next("BoxTeardown");
  await tenantApi(env.TENANT, "tenant").call("revokeHost", {
    tenantId: "tenant",
    hostId: id,
    hostName: id,
    drainUntil: await pass(id, 0),
    alreadyRevoked: false,
  });
  const { state } = await rowsIn("TENANT", "tenant", `SELECT state FROM session_records WHERE session_id = '${id}'`);
  assert.equal(state, "Stopped");
  await deleteConfiguration(id);
});

test("a build whose host is revoked while it runs is read again, and its configuration stays Active", async (t) => {
  const id = "revoked-running";
  const channel = await runBuild(id);
  t.after(channel.close);
  await tenantApi(env.TENANT, "tenant").call("revokeHost", {
    tenantId: "tenant",
    hostId: id,
    hostName: id,
    drainUntil: await pass(id, 0),
    alreadyRevoked: false,
  });
  const { configuration, reads } = await prebuildState(id);
  assert.deepEqual({ configuration, reads }, { configuration: "Active", reads: 1 });
  await deleteConfiguration(id);
});

test("a pause, an activation and a delete after the host failed the teardown each tear the box down again", async (t) => {
  const id = "stuck-box";
  const channel = await runBuild(id);
  t.after(channel.close);
  await setStatus(id, "Inactive");
  await stopHarness(id, channel);
  await refuseTeardown(id, channel);
  for (const status of ["Inactive", "Active", "Active"] as const) {
    await setStatus(id, status);
    await refuseTeardown(id, channel);
  }
  assert.deepEqual(await deleteConfiguration(id), { deleted: true });
  await refuseTeardown(id, channel);
  assert.deepEqual(await deleteConfiguration(id), { deleted: true });
  await confirmTeardown(id, channel);
  assert.deepEqual(await deleteConfiguration(id), { deleted: false });
});

test("a delete that could not drop its base image hold keeps the configuration, and the next delete drops both", async (t) => {
  const id = "held-base";
  const channel = await runBuild(id);
  t.after(channel.close);
  const base = "b".repeat(64);
  await store(`INSERT INTO prebuild_base_images VALUES ('${base}', '${"e".repeat(64)}', '${"f".repeat(64)}', 1)`);
  await env.RELEASES.put(baseHoldKey(base, "tenant"), "{}");
  await env.TENANT.getByName("tenant").refuseBucket("RELEASES", "delete");
  await assert.rejects(deleteConfiguration(id));
  assert.equal((await prebuildState(id)).configuration, "Inactive");

  assert.deepEqual(await deleteConfiguration(id), { deleted: true });
  assert.equal(await env.RELEASES.head(baseHoldKey(base, "tenant")), null);
  assert.equal((await rowsIn("TENANT", "tenant", "SELECT count(*) AS bases FROM prebuild_base_images")).bases, 0);
});

test("a snapshot that arrives while a stop takes over its order is stored", async (t) => {
  await enrol("crossed-stop");
  await runTurn("crossed-stop", "crossed-stop");
  const channel = await dial("crossed-stop");
  t.after(channel.close);
  const request = await askSnapshot("crossed-stop", channel);
  const host = env.HOST.getByName("crossed-stop");
  await host.holdAsk();
  const answered = answerSnapshot(request, channel);
  await host.askStarted();
  await stopSession("crossed-stop");
  await host.finishAsk();
  await answered;
  assert.equal((await channel.next("BoxTeardown")).sessionId, "crossed-stop");
  assert.deepEqual(await ended("crossed-stop"), { state: "Failed", reason: "SnapshotNotStored", stored: 1, failed: 0 });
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

test("an eviction and a revoke during a snapshot end the turn SnapshotNotStored", async (t) => {
  await enrol("evicted");
  await runTurn("evicted", "evicted");
  const evicted = await dial("evicted");
  t.after(evicted.close);
  const request = await askSnapshot("evicted", evicted);
  await evicted.beat({ sessionIds: ["evicted"], turnIds: [] }, 1);
  assert.deepEqual(await ended("evicted"), { state: "Failed", reason: "SnapshotNotStored", stored: 0, failed: 0 });
  await answerSnapshot(request, evicted);
  assert.equal((await ended("evicted")).stored, 1);

  await enrol("revoked");
  await runTurn("revoked", "revoked");
  await askSnapshot("revoked", await dial("revoked"));
  await tenantApi(env.TENANT, "tenant").call("revokeHost", {
    tenantId: "tenant",
    hostId: "revoked",
    hostName: "revoked",
    drainUntil: await pass("revoked", 0),
    alreadyRevoked: false,
  });
  assert.deepEqual(await ended("revoked"), { state: "Failed", reason: "SnapshotNotStored", stored: 0, failed: 1 });
});

test("the host object forgets a snapshot order at the next order for its box, and at a Welcome once its turn is over", async (t) => {
  await enrol("forgets");
  await runTurn("forgets", "forgets");
  const host = env.HOST.getByName("forgets");
  const first = await dial("forgets");
  const request = await askSnapshot("forgets", first);
  await host.send({ type: "BoxDiscard", sessionId: "forgets", boxId: "stale" });
  assert.deepEqual(await host.askedSnapshots(), [request]);
  await host.send({ type: "BoxTeardown", sessionId: "forgets", boxId: "box" });
  assert.deepEqual(await host.askedSnapshots(), []);

  await first.next("BoxTeardown");
  await first.beat({ sessionIds: ["forgets"], turnIds: ["forgets"] });
  await askSnapshot("forgets", first);
  await answerSnapshot(request, first);
  assert.deepEqual(await host.askedSnapshots(), [request]);
  first.close();
  const second = await dial("forgets", first.received());
  t.after(second.close);
  assert.deepEqual(await host.askedSnapshots(), []);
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
  await completed.channel.send(complete("missed-completed"));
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
