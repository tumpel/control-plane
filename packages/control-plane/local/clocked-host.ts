import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { CloseCode } from "@tumpel/schemas";
import { createTestHarness, unstable_readConfig } from "wrangler";
import type { Channel, HostLine, HostMessage } from "../../control-plane-test/test/channel.ts";
import { dialSigned } from "../../control-plane-test/test/signed-host.ts";
import { turnSnapshotIdOf } from "../src/id.ts";
import { tenantApi } from "../src/tenant-api.ts";
import { emptySessionDetails, emptyTurnDetails, type SnapshotRequest } from "../src/tenant-records.ts";
import { listenGitHubStub } from "./github-stub.ts";
import { supervisorApiAt } from "./supervisor-api.ts";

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

export const IDLE = { sessionIds: [], turnIds: [] };
const root = fileURLToPath(new URL("..", import.meta.url));
export const gitHub = await listenGitHubStub();
export const SECRETS_KEK = randomBytes(32).toString("base64");

export const harness = createTestHarness({
  root,
  workers: [
    {
      config: {
        ...unstable_readConfig({ config: `${root}/wrangler.jsonc` }),
        main: "local/clocked-worker.ts",
        services: [],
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
    supervisorApiAt("localhost"),
  ],
});

export const worker = harness.getWorker();
const keys = generateKeyPairSync("ed25519");
const publicKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
export const origin = (await harness.listen()).url.href;
const supervisorApi = origin.replace(new URL(origin).hostname, "localhost");
await worker.applyD1Migrations("DB");
export const env = (await worker.getEnv()) as LocalEnv;

await env.DB.prepare(
  "INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('tenant', 't', 1, 1)",
).run();

export const rowsIn = async (
  object: "HOST" | "TENANT",
  name: string,
  query: string,
): Promise<Record<string, unknown>> => {
  const [row] = await (await worker.getDurableObjectStorage(object, { name })).exec(query);
  return (row ?? {}) as Record<string, unknown>;
};

export const rowsWritten = async (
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

export const store = (statement: string): Promise<unknown> => rowsIn("TENANT", "tenant", statement);

const SESSION_DETAILS = JSON.stringify({
  ...emptySessionDetails,
  endpoint: "http://api.localhost",
  modelSource: "Call",
  boxRetention: "Auto",
});

export const TURN_DETAILS = JSON.stringify({ ...emptyTurnDetails, model: "model", modelSource: "Call" });

export const session = (sessionId: string, hostId: string, state: string, openTurnId?: string): string => {
  const details =
    openTurnId === undefined
      ? SESSION_DETAILS
      : JSON.stringify({ ...JSON.parse(SESSION_DETAILS), newestTurnId: openTurnId, openTurnIds: [openTurnId] });
  return `INSERT INTO session_records (session_id, is_open, state, entered_at, principal_id, persona_id, repository, harness, harness_version,
     model, host_id, box_id, box_memory_mib, box_disk_mib, last_turn_id, last_turn_state, last_turn_at, created_at, updated_at, details)
   VALUES ('${sessionId}', ${state === "Archived" ? 0 : 1}, '${state}', 1, 'principal', 'persona', 'https://github.com/a/b', 'ClaudeCode', '1',
     'model', '${hostId}', 'box', 4096, 20480, '${openTurnId ?? "turn"}', '${openTurnId === undefined ? "Completed" : "Open"}', 1, 1, 1, '${details}')`;
};

export const runTurn = async (turnId: string, hostId: string, details: object = {}): Promise<void> => {
  await store(session(turnId, hostId, "Running", turnId));
  await store(
    `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
     VALUES ('${turnId}', '${turnId}', 1, 'Running', 'Working', 1, '${hostId}', 'box', 1, 1, 'prompt',
       '${JSON.stringify({ ...JSON.parse(TURN_DETAILS), ...details })}')`,
  );
};

export const SNAPSHOT_DEADLINE_MS = 900_000;
export const failedAt = "2100-01-01T00:00:00Z";

export const askSnapshot = async (id: string, channel: Channel): Promise<SnapshotRequest> => {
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

export const complete = (turnId: string): Extract<HostMessage, { type: "TurnComplete" }> => ({
  type: "TurnComplete",
  turnId,
  lastLineSeq: 0,
  completedAt: new Date().toISOString(),
});

export const resent = async (id: string, first: Channel): Promise<Channel> => {
  assert.equal((await first.closed).code, CloseCode.StoreFailed);
  assert.equal((await turnRow(id)).state, "Running");
  const second = await dial(id, first.received());
  await Promise.all(first.unacked().map(second.send));
  return second;
};

export const answerSnapshot = async (
  { snapshotId, storageKey }: Pick<SnapshotRequest, "snapshotId" | "storageKey">,
  channel: Channel,
): Promise<void> => {
  await env.STORE.put(storageKey, "snapshot");
  await channel.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
};

export const restart = (object: "HOST" | "TENANT", name: string): Promise<void> =>
  assert.rejects(env[object].getByName(name).restart());

export const turnRow = (turnId: string): Promise<Record<string, unknown>> =>
  rowsIn("TENANT", "tenant", `SELECT * FROM turn_records WHERE turn_id = '${turnId}'`);

export const ended = async (turnId: string): Promise<Record<string, unknown>> => {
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

export const stopSession = (sessionId: string): Promise<unknown> =>
  tenantApi(env.TENANT, "tenant").call("stopSession", {
    tenantId: "tenant",
    sessionId,
    cancelledBy: "a person",
    now: Date.now(),
  });

export const pass = (hostId: string, ms: number): Promise<number> => env.HOST.getByName("clock").pass(ms, hostId);

export const enrol = async (hostId: string): Promise<void> => {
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

export const dial = async (hostId: string, line?: HostLine): Promise<Channel> => {
  const channel = dialSigned({ origin: supervisorApi, hostId, key: keys.privateKey, line });
  await channel.welcome;
  return channel;
};
