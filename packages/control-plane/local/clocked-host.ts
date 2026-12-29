import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { D1Database } from "@cloudflare/workers-types/index.ts";
import { createTestHarness, unstable_readConfig } from "wrangler";
import type { Channel, Held, HostLine, HostMessage } from "../../control-plane-test/test/channel.ts";
import { dialSigned } from "../../control-plane-test/test/signed-host.ts";
import { CURRENT_RELEASE_KEY } from "../src/releases.ts";
import { tenantApi } from "../src/tenant-api.ts";
import { emptySessionDetails, emptyTurnDetails, type SnapshotRequest } from "../src/tenant-records.ts";
import { openTranscript } from "../src/turn-transcripts.ts";
import { listenGitHubStub } from "./github-stub.ts";
import { localRelease } from "./release.ts";
import { supervisorApiAt } from "./supervisor-api.ts";

type LocalEnv = {
  DB: D1Database;
  STORE: { put(key: string, value: string): Promise<unknown>; head(key: string): Promise<unknown> };
  RELEASES: { put(key: string, value: string): Promise<unknown>; head(key: string): Promise<unknown> };
  TENANT: {
    getByName(name: string): ReturnType<Parameters<typeof tenantApi>[0]["getByName"]> & {
      restart(): Promise<void>;
      refuseTranscripts(): Promise<void>;
      refuseDrop(): Promise<void>;
      deleteSnapshot(message: { tenantId: string; storageKey: string }): Promise<void>;
    };
  };
  TENANT_METRICS: {
    getByName(name: string): {
      pass(ms: number): Promise<number>;
      recorded(count: number): Promise<unknown[]>;
    };
  };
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
    { configPath: "../work/wrangler.jsonc" },
  ],
});

export const worker = harness.getWorker();
const keys = generateKeyPairSync("ed25519");
const publicKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
export const origin = (await harness.listen()).url.href;
const supervisorApi = origin.replace(new URL(origin).hostname, "localhost");
await worker.applyD1Migrations("DB");
export const env = (await worker.getEnv()) as LocalEnv;
await env.RELEASES.put(CURRENT_RELEASE_KEY, JSON.stringify(localRelease()));

await env.DB.prepare(
  "INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('tenant', 't', 1, 1)",
).run();

export const rowsIn = async (name: string, query: string): Promise<Record<string, unknown>> => {
  const [row] = await (await worker.getDurableObjectStorage("TENANT", { name })).exec(query);
  return (row ?? {}) as Record<string, unknown>;
};

export const rowsWritten = async (name: string, step: () => Promise<unknown>): Promise<number> => {
  const total = async (): Promise<number> => Number((await rowsIn(name, "SELECT total_changes() AS written")).written);
  const start = await total();
  await step();
  return (await total()) - start;
};

export const store = (statement: string): Promise<unknown> => rowsIn("tenant", statement);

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
  const turn = {
    turnId,
    tenantId: "tenant",
    hostId,
    sessionId: turnId,
    harness: "ClaudeCode" as const,
    lastLineSeq: 0,
  };
  await openTranscript(env.DB, turn, Date.now());
  await env.DB.prepare(
    `UPDATE turn_transcripts SET outcome = '{"result":"Success","cost":"None"}' WHERE turn_id = '${turnId}'`,
  ).run();
};

export const failedAt = "2100-01-01T00:00:00Z";

export const complete = (turnId: string): Extract<HostMessage, { type: "TurnComplete" }> => ({
  type: "TurnComplete",
  turnId,
  lastLineSeq: 0,
  completedAt: new Date().toISOString(),
});

export const answerSnapshot = async (
  { snapshotId, storageKey }: Pick<SnapshotRequest, "snapshotId" | "storageKey">,
  channel: Channel,
): Promise<void> => {
  await env.STORE.put(storageKey, "snapshot");
  await channel.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
};

export const restart = (): Promise<void> => assert.rejects(env.TENANT.getByName("tenant").restart());

export const turnRow = (turnId: string): Promise<Record<string, unknown>> =>
  rowsIn("tenant", `SELECT * FROM turn_records WHERE turn_id = '${turnId}'`);

export const ended = async (turnId: string): Promise<Record<string, unknown>> => {
  const { state, details } = await turnRow(turnId);
  const { failure } = JSON.parse(String(details));
  const { stored, failed } = await rowsIn(
    "tenant",
    `SELECT json_array_length(details, '$.snapshots') AS stored, json_array_length(details, '$.snapshotFailures') AS failed
     FROM session_records WHERE session_id = '${turnId}'`,
  );
  return { state, reason: failure?.reason, stored, failed };
};

export const stopSession = async (sessionId: string): Promise<unknown> =>
  tenantApi(env.TENANT, "tenant").call("stopSession", {
    tenantId: "tenant",
    sessionId,
    cancelledBy: "a person",
    now: await pass(0),
  });

export const pass = (ms: number): Promise<number> => env.TENANT_METRICS.getByName("clock").pass(ms);

export const enrol = async (hostId: string): Promise<void> => {
  await env.DB.prepare(
    `INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at)
     VALUES ('${hostId}', 'tenant', '${hostId}', 'Enrolled', 'Amd64', 8, 68719476736, '${publicKey}', '1', 1, 1)`,
  ).run();
};

export const dial = async (hostId: string, line?: HostLine, held: Held = IDLE): Promise<Channel> => {
  const channel = dialSigned({ origin: supervisorApi, hostId, key: keys.privateKey, line, held });
  await channel.welcome;
  return channel;
};
