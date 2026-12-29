import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import type { D1Database } from "@cloudflare/workers-types/index.ts";
import { TenantApiProtocol } from "@tumpel/schemas";
import { createTestHarness, unstable_readConfig } from "wrangler";
import {
  type Channel,
  dial,
  type GuestRange,
  type HostLine,
  type HostMessage,
} from "../../control-plane-test/test/channel.ts";
import { dialSigned } from "../../control-plane-test/test/signed-host.ts";
import { sha256Hex } from "../src/crypto.ts";
import { linkInstallation, storeApp } from "../src/github-store.ts";
import { CLAUDE_CODE_VERSION } from "../src/harness-catalog.ts";
import { keyStoreOf } from "../src/key-store.ts";
import type { CopyTurn, OldTurns } from "../src/old-transcripts.ts";
import { personaFileKey } from "../src/persona-files.ts";
import { baseManifestKey, CURRENT_RELEASE_KEY, kernelKey, rootfsKey } from "../src/releases.ts";
import { emptySessionDetails, emptyTurnDetails } from "../src/tenant-records.ts";
import { mintTurnToken, TURN_TOKEN_SIGNING_PURPOSE } from "../src/turn-token.ts";
import type { DueWork, TenantWork, WorkMessage } from "../src/work.ts";
import { listenGitHubStub } from "./github-stub.ts";
import { localBaseManifest, localRelease } from "./release.ts";
import { supervisorApiAt } from "./supervisor-api.ts";
import { vapidSecrets, vapidVars } from "./vapid.ts";

export type Told = { name: string; dueAt?: string; cron?: string; work?: DueWork };

type LocalEnv = {
  DB: D1Database;
  TENANT: {
    getByName(name: string): TenantWork &
      OldTurns & {
        handle(request: object): Promise<object>;
        failNext(
          failure: "Depth" | "Read" | "Lookup" | "Queue" | "Archive" | "Clock" | "Table" | "Judge",
          failures?: number,
        ): Promise<void>;
        setCopyStep(step: "Free" | "Hold" | "Fail" | "RefuseSecondFile"): Promise<void>;
        refuseDeletes(times: number): Promise<void>;
        copyIsHeld(): Promise<boolean>;
        keepCopyPlace(key: string, place: CopyTurn): Promise<void>;
        copiesEnded(): Promise<number>;
        takeQueued(): Promise<WorkMessage[]>;
        takeListed(): Promise<string[]>;
        refuseWrites(owner: string): Promise<void>;
        deleteAtOnce(): Promise<void>;
        takeHeard(): Promise<string[]>;
        takeDeliveries(count: number): Promise<{ metrics: unknown; stored: boolean }[]>;
        takeTold(): Promise<Told[]>;
        ringForReal(): Promise<void>;
        takeDeletionDelays(): Promise<(number | undefined)[]>;
        alarmAt(): Promise<number | null>;
        resetOn(reset: { messageType: HostMessage["type"]; when: "Before" | "After" }): Promise<void>;
        hold(step: "Lookup" | "Fleet" | "Wake" | "Revoked" | "Row" | "Write"): Promise<void>;
        reached(): Promise<void>;
        release(): Promise<void>;
        reset(release?: string): Promise<void>;
        pass(ms: number): Promise<number>;
        ring(retryCount?: number): Promise<void>;
      };
  };
  WORK: { send(message: WorkMessage): Promise<unknown> };
  CALLS: { send(message: WorkMessage): Promise<unknown> };
  HOST: { getByName(name: string): { untilClosed(): Promise<void> } };
  RELEASES: { put(key: string, value: Uint8Array): Promise<unknown>; delete(key: string): Promise<unknown> };
  STORE: {
    put(key: string, value: string): Promise<unknown>;
    delete(key: string): Promise<void>;
    list(options: { prefix: string }): Promise<{ objects: { key: string }[] }>;
  };
};

type Turn = {
  state: string;
  reason?: string;
  detail?: string;
  lineCount: number;
  boxMemory?: { reservedMib: number; usedMib?: number };
};

export type Address = {
  origin?: string;
  headers?: Record<string, string>;
  line?: HostLine;
  signed?: boolean;
  protocolVersion?: number;
  guestProtocol?: GuestRange;
};

type Session = { sessionId: string; state: string; boxMemoryMib: number };

export type Created = { kind: string; subscription?: { subscriptionId: string } };

export const SETTINGS_DIGEST = "0".repeat(64);
export const HOUR = 3_600_000;
export const QUEUED = 16;
export const REVOKED_HOSTS = [
  "0e1a7c52-6a53-4c1e-9d0b-3f4f5b1c2d01",
  "0e1a7c52-6a53-4c1e-9d0b-3f4f5b1c2d02",
  "0e1a7c52-6a53-4c1e-9d0b-3f4f5b1c2d03",
];
const SIGNED_HOSTS = [
  "again",
  "taken",
  "raced",
  "warned",
  "passes",
  "refuses",
  "overloads",
  "overlaps",
  "withdraws",
  "stranger",
  "twice",
  "mine",
  "other",
  "dropped",
  "waited",
  "restarted",
  "switches",
  "resteered",
  "overtaken",
  "snapping",
  "signs",
  "writes",
  "stored-points",
  "stored-pair",
  "stored-step",
  "stored-question",
  "unstored",
  ...REVOKED_HOSTS,
];
export const RESULT = JSON.stringify({ type: "result", subtype: "success", is_error: false });
const SECRETS_KEK = randomBytes(32).toString("base64");
type Question = { state: string; questions: { ruling: { instructions: string } } };
export type Ruling = { choice: "Yes" | "No"; probability: number };
export const arbiter = {
  asked: [] as Question[],
  rule: (_: Question): Promise<Ruling> | Ruling => ({ choice: "No", probability: 1 }),
};
const arbiterServer = createServer(async (incoming, outgoing) => {
  const question = JSON.parse(await text(incoming)) as Question;
  arbiter.asked.push(question);
  const { choice, probability } = await arbiter.rule(question);
  const probabilities = { Yes: 1 - probability, No: 1 - probability, [choice]: probability };
  outgoing.setHeader("content-type", "application/json");
  outgoing.end(
    JSON.stringify({
      model: "model",
      answers: { ruling: { type: "choice", choice, confidence: 2 * probability - 1, probabilities } },
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  );
});
await new Promise<void>((resolve) => arbiterServer.listen(0, "127.0.0.1", resolve));
arbiterServer.unref();
arbiterServer.on("connection", (socket) => socket.unref());
const arbiterOrigin = `http://127.0.0.1:${(arbiterServer.address() as AddressInfo).port}`;
const SYSTEM_ONE_BASE = { TypeSafe: arbiterOrigin, OpenRouter: arbiterOrigin };
const ARBITER_CALL_SECONDS = 2;

const { origin: gitHub } = await listenGitHubStub();

const SUPERVISOR_API_HOST = "localhost";
const root = fileURLToPath(new URL("..", import.meta.url));
const config = unstable_readConfig({ config: `${root}/wrangler.jsonc` });
const work = unstable_readConfig({ config: `${root}/../work/wrangler.jsonc` });
const consumers: { queue: string; dead_letter_queue?: string }[] = work.queues.consumers ?? [];
export const QUEUE_TRIES = 2;
const DEAD_LETTERS = "dead-letters";
export const harness = createTestHarness({
  root,
  workers: [
    {
      config: {
        ...config,
        main: "local/call-depth-worker.ts",
        triggers: { crons: [] },
      },
      vars: {
        ...vapidVars,
        API_ORIGIN: "http://api.localhost",
        DASHBOARD_ORIGIN: "http://dashboard.localhost",
        GITHUB_API_ORIGIN: gitHub,
        SYSTEM_ONE_BASE,
        TUMPEL_SETTINGS: { ...(config.vars.TUMPEL_SETTINGS as object), arbiterCallSeconds: ARBITER_CALL_SECONDS },
      },
      secrets: {
        R2_ACCOUNT_ID: "account",
        R2_ACCESS_KEY_ID: "key",
        R2_SECRET_ACCESS_KEY: "secret",
        RELEASES_ACCESS_KEY_ID: "key",
        RELEASES_SECRET_ACCESS_KEY: "secret",
        SECRETS_KEK,
        ...vapidSecrets,
      },
    },
    { ...supervisorApiAt(SUPERVISOR_API_HOST), vars: { SIGNED_HOSTS } },
    {
      config: {
        ...work,
        main: "local/unlisting-work.ts",
        triggers: { crons: [] },
        vars: { TRIES: QUEUE_TRIES, SYSTEM_ONE_BASE, ARBITER_CALL_SECONDS },
        queues: { consumers: consumers.map((consumer) => ({ ...consumer, max_retries: QUEUE_TRIES - 1 })) },
      },
    },
    { configPath: "../clock/wrangler.jsonc" },
    {
      config: {
        name: DEAD_LETTERS,
        main: "local/dead-letters.ts",
        compatibility_date: work.compatibility_date,
        kv_namespaces: [{ binding: "READ", id: "read" }],
        queues: { consumers: consumers.map((consumer) => ({ queue: consumer.dead_letter_queue ?? "" })) },
      },
    },
  ],
});
const worker = harness.getWorker();
const keys = generateKeyPairSync("ed25519");
const publicKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");

const origin = (await harness.listen()).url.href;
export const apiOrigin = origin;
export const supervisorApi = origin.replace(new URL(origin).hostname, SUPERVISOR_API_HOST);
await worker.applyD1Migrations("DB");
export const env = (await worker.getEnv()) as LocalEnv;
const { READ } = (await harness.getWorker(DEAD_LETTERS).getEnv()) as {
  READ: { get(workId: string): Promise<string | null> };
};
export const isDead = async (workId: string): Promise<boolean> => (await READ.get(workId)) !== null;

const SESSION_DETAILS = {
  ...emptySessionDetails,
  endpoint: "http://api.localhost",
  modelSource: "Call",
  boxRetention: "Off",
};
const TURN_DETAILS = { ...emptyTurnDetails, model: "model", modelSource: "Call" };

export const openTenant = async (tenantId: string, hostIds: string[]) => {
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

  const start = async (
    own: { boxMemoryMib?: number; tags?: string[]; prompt?: string } = {},
    now = 10,
    startedBy: object = { kind: "Person", principalId: "principal" },
  ): Promise<Session> => {
    const { started } = (await call("startSession", {
      input: {
        principalId: "principal",
        startedBy,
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

  const connect = async (
    hostId: string,
    turnIds: string[],
    received = 0,
    { signed = false, ...address }: Address = {},
  ): Promise<Channel> => {
    const channel = (signed ? dialSigned : dial)({
      origin,
      hostId,
      key: keys.privateKey,
      boxCapacity: QUEUED,
      received,
      ...address,
    });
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
  await env.STORE.put(personaFileKey(tenantId, SETTINGS_DIGEST), JSON.stringify({ model: "haiku" }));
  await store(
    `INSERT INTO persona_files (persona_id, path, digest, size_bytes, created_at, updated_at)
     VALUES ('persona', '.claude/settings.json', '${SETTINGS_DIGEST}', 1, 1, 1)`,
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

const putRelease = (key: string, value: object | string): Promise<unknown> =>
  env.RELEASES.put(key, new TextEncoder().encode(JSON.stringify(value)));

export const publish = (release: object | string): Promise<unknown> => putRelease(CURRENT_RELEASE_KEY, release);

await publish(localRelease());

export const openRepositories = async (tenantId: string): Promise<void> => {
  const app = await (await fetch(`${gitHub}/app-manifests/code/conversions`, { method: "POST" })).json();
  await storeApp(env.DB, keyStoreOf({ SECRETS_KEK }), app, null, 1);
  await linkInstallation(env.DB, tenantId, { id: 2001, account: { id: 1001, login: "local-user", type: "User" } }, 1);
  for (const base of localRelease().bases) {
    await putRelease(baseManifestKey(base), localBaseManifest());
    await putRelease(rootfsKey(base), {});
    await putRelease(kernelKey(base), {});
  }
};

const joinTenant = async (tenantId: string): Promise<string> => {
  const principalId = `person-${tenantId}`;
  for (const statement of [
    `INSERT INTO principals (principal_id, email, created_at, updated_at) VALUES ('${principalId}', '${tenantId}@localhost', 1, 1)`,
    `INSERT INTO memberships (tenant_id, principal_id, role, created_at) VALUES ('${tenantId}', '${principalId}', 'Member', 1)`,
  ])
    await env.DB.prepare(statement).run();
  return principalId;
};

export const requestsWith =
  (token: string) =>
  (path: string, init: RequestInit): Promise<Response> =>
    fetch(new URL(path, origin), { ...init, headers: { authorization: `Bearer ${token}` } });

export const personToken = async (tenantId: string): Promise<string> => {
  const principalId = await joinTenant(tenantId);
  const token = randomBytes(32).toString("base64url");
  await env.DB.prepare(
    `INSERT INTO devices (device_id, token_sha256, tenant_id, principal_id, name, created_at, last_used_at)
     VALUES ('device-${tenantId}', '${await sha256Hex(token)}', '${tenantId}', '${principalId}', 'laptop', 1, 1)`,
  ).run();
  return token;
};

export const personRequests = async (tenantId: string) => requestsWith(await personToken(tenantId));

export const turnRequests = async (tenantId: string, id: string, now: number, turnId = id) => {
  const principalId = await joinTenant(tenantId);
  const key = await keyStoreOf({ SECRETS_KEK }).signingKey(TURN_TOKEN_SIGNING_PURPOSE);
  const token = await mintTurnToken(key, { tenantId, principalId, sessionId: id, turnId, expiresAt: now + HOUR });
  return requestsWith(token);
};

export const boxGone = (id: string): HostMessage => ({ type: "BoxGone", sessionId: id, boxId: id });

export const claimOffer = async (channel: Channel): Promise<void> => {
  const { turnId, boxId } = await channel.next("TurnOffer");
  await channel.send({ type: "TurnClaim", turnId, boxId });
  await channel.next("TurnClaimed");
};

export const line = (turnId: string, firstLineSeq: number): HostMessage => ({
  type: "TurnLines",
  turnId,
  firstLineSeq,
  lines: ["{}"],
});

export const planFor = async (
  call: (operation: string, input: object) => Promise<object>,
  sessionId: string,
  { now = Date.now(), lifetimeMs = HOUR, events = ["TurnFailed"], crewTags = [] as string[] } = {},
) => {
  const expiresAt = new Date(now + lifetimeMs).toISOString();
  const subscription = { sessionId, prompt: "The plan", goal: "goal", events, crewTags, expiresAt };
  return ((await call("createSubscription", { subscription, now })) as { created: Created }).created;
};
