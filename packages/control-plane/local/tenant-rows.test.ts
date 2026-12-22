import assert from "node:assert/strict";
import { createECDH, generateKeyPairSync, randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { TenantApiProtocol } from "@tumpel/schemas";
import { createTestHarness } from "wrangler";
import { CURRENT_RELEASE_KEY } from "../src/releases.ts";
import { emptySessionDetails, emptyTurnDetails } from "../src/tenant-records.ts";
import { localRelease } from "./release.ts";

type TenantAnswer = { result: Record<string, unknown> };
type TenantStub = { handle(request: object): Promise<TenantAnswer> };
type LocalEnv = {
  DB: { prepare(query: string): { run(): Promise<unknown> } };
  STORE: {
    put(key: string, value: string): Promise<unknown>;
    list(options: { prefix: string }): Promise<{ objects: { key: string }[] }>;
  };
  RELEASES: { put(key: string, value: Uint8Array): Promise<unknown> };
  TENANT: { getByName(name: string): TenantStub };
};
type Point = { blobs: [metric: string, dimensions: string]; doubles: [value: number] };

const ARCHIVED = 5000;
const HELD = 14;
const ELSEWHERE = 26;
const DETAILS = JSON.stringify({
  ...emptySessionDetails,
  endpoint: "http://api.localhost",
  modelSource: "Call",
  boxRetention: "Auto",
});
const TURN_DETAILS = JSON.stringify({ ...emptyTurnDetails, model: "model", modelSource: "Call" });

const points: Point[] = [];
const requests = new EventEmitter();
const server = createServer(async (incoming, outgoing) => {
  const body = await text(incoming);
  if (incoming.url === "/points") {
    points.push(JSON.parse(body));
    outgoing.end();
  }
  requests.emit(incoming.url ?? "", outgoing);
});
await once(server.listen(0, "127.0.0.1"), "listening");
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const vapid = generateKeyPairSync("ec", {
  namedCurve: "P-256",
  publicKeyEncoding: { type: "spki", format: "der" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const harness = createTestHarness({
  root: fileURLToPath(new URL("..", import.meta.url)),
  workers: [
    {
      configPath: "wrangler.jsonc",
      vars: { MISTRAL_CONSOLE_ORIGIN: origin },
      secrets: {
        SECRETS_KEK: randomBytes(32).toString("base64"),
        VAPID_PUBLIC_KEY: vapid.publicKey.subarray(-65).toString("base64url"),
        VAPID_PRIVATE_KEY: vapid.privateKey,
        VAPID_SUBJECT: "mailto:push@localhost",
      },
      bindingOverrides: { METRICS: "metrics-recorder" },
    },
    {
      config: {
        name: "metrics-recorder",
        main: "local/metrics-recorder.ts",
        compatibility_date: "2026-10-01",
        vars: { RECORDER_ORIGIN: origin },
      },
    },
  ],
});
const worker = harness.getWorker();
let env: LocalEnv;

const call = async (operation: string, input: object): Promise<Record<string, unknown>> => {
  const request = { tenantApiVersion: TenantApiProtocol.Version, operation, input: { tenantId: "tenant", ...input } };
  const answer = await env.TENANT.getByName("tenant").handle(request);
  assert.ok("result" in answer, JSON.stringify(answer));
  return answer.result;
};

const store = async (statement: string): Promise<unknown[]> =>
  (await worker.getDurableObjectStorage("TENANT", { name: "tenant" })).exec(statement);

const reported = async (metric: string, operation: string): Promise<number> => {
  const at = points.findIndex(({ blobs }) => blobs[0] === metric && JSON.parse(blobs[1]).operation === operation);
  const [point] = at === -1 ? [] : points.splice(at, 1);
  if (point !== undefined) return point.doubles[0];
  await once(requests, "/points");
  return reported(metric, operation);
};

const rowsOf = async (operation: string): Promise<{ read: number; written: number }> => ({
  read: await reported("controlplane.operation.rowsRead", operation),
  written: await reported("controlplane.operation.rowsWritten", operation),
});

const heartbeat = (): Promise<unknown> =>
  call("hostHeartbeat", {
    hostId: "host",
    boxCapacity: 50,
    usage: {
      loadAverage: 1,
      memoryAvailableMib: 60000,
      diskBudgetMib: 2000000,
      diskHeldMib: 0,
      memoryBudgetMib: 65536,
      memoryHeldMib: 65536,
    },
    diskFree: { state: "NotReported" },
    reportedHealth: "Healthy",
    now: Date.now(),
    channelProtocol: 60,
    heldSessionIds: Array.from({ length: HELD }, (_, index) => `running-${index + 1}`),
    heldClaudeSetupIds: [],
    heldTurnIds: Array.from({ length: HELD }, (_, index) => `turn-running-${index + 1}`),
  });

const LAST_TURNS = {
  Completed: { isOpen: 0, phase: "Ended", last: "Completed" },
  Running: { isOpen: 1, phase: "Working", last: "Open" },
  Offered: { isOpen: 1, phase: "Waiting", last: "Open" },
};

const storeSessions = async (
  prefix: string,
  count: number,
  state: string,
  turnState: keyof typeof LAST_TURNS,
  hostId = "host",
): Promise<void> => {
  const { isOpen, phase, last } = LAST_TURNS[turnState];
  const turnIds = "json_array('turn-' || session_id)";
  await store(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count}),
      named AS (SELECT i, '${prefix}-' || i AS session_id FROM n)
    INSERT INTO session_records
    SELECT session_id, ${state === "Archived" ? 0 : 1}, '${state}', i, 'principal', 'persona', 'https://github.com/a/b', 'ClaudeCode',
      '1', 'model', '${hostId}', 'box-' || session_id, 4096, 20480, 0, 0, 'turn-' || session_id, '${last}', i, i, i,
      json_set('${DETAILS}', '$.turnIds', ${turnIds}, '$.openTurnIds', ${isOpen === 1 ? turnIds : "json_array()"},
        '$.tags', json_array('${prefix}-crew-' || (i / 8)))
    FROM named`);
  await store(`
    INSERT INTO session_record_tags (tag, session_id)
    SELECT json_extract(details, '$.tags[0]'), session_id FROM session_records WHERE session_id LIKE '${prefix}-%'`);
  await store(`
    INSERT INTO turn_records
    SELECT last_turn_id, session_id, ${isOpen}, '${turnState}', '${phase}', created_at, 0, host_id, box_id, 0, created_at, updated_at,
      'prompt', '${TURN_DETAILS}'
    FROM session_records WHERE session_id LIKE '${prefix}-%'`);
};

const storeOldSession = (sessionId: string): Promise<unknown> =>
  store(`
    INSERT INTO sessions (session_id, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model, state,
      last_line_seq, endpoint, created_at, updated_at)
    SELECT session_id, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model, state,
      last_line_seq, 'http://api.localhost', created_at, updated_at
    FROM session_records WHERE session_id = '${sessionId}'`);

before(async () => {
  await harness.listen();
  await worker.applyD1Migrations("DB");
  env = (await worker.getEnv()) as LocalEnv;
  await env.RELEASES.put(CURRENT_RELEASE_KEY, new TextEncoder().encode(JSON.stringify(localRelease())));
  await env.DB.prepare(
    "INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('tenant', 't', 1, 1)",
  ).run();
  await env.DB.prepare(
    `INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at, memory_oversubscription_percent)
     VALUES ('host', 'tenant', 'host', 'Enrolled', 'Amd64', 8, 68719476736, 'key', '1', 1, 1, 0)`,
  ).run();
  await store(
    `INSERT INTO host_reports (host_id, box_capacity, channel_protocol, memory_budget_mib, memory_held_mib, memory_available_mib, disk_budget_mib, disk_held_mib, load_average, heard_at, created_at, present)
     SELECT value, 50, 60, 65536, 65536, 60000, 2000000, 0, 1, 1, 1, 1 FROM json_each('["host", "other-host"]')`,
  );
  await storeSessions("archived", ARCHIVED, "Archived", "Completed");
  await storeSessions("running", HELD, "Running", "Running");
  await storeSessions("elsewhere", ELSEWHERE, "Running", "Running", "other-host");
});

after(async () => {
  await harness.close();
  server.close();
});

test("a heartbeat reads the open sessions and the waiting turns, not the archived sessions", async () => {
  await heartbeat();
  await rowsOf("hostHeartbeat");
  await heartbeat();
  const idle = await rowsOf("hostHeartbeat");
  assert.ok(idle.read > 0 && idle.read <= 200, `a heartbeat with nothing waiting read ${idle.read} rows`);

  await storeSessions("waiting", 4, "Stopped", "Offered");
  await heartbeat();
  const waiting = await rowsOf("hostHeartbeat");
  assert.ok(
    waiting.read > idle.read && waiting.read <= 1500,
    `a heartbeat with four turns waiting read ${waiting.read} rows`,
  );
});

test("a list by tag reads that tag's sessions and pages them newest first", async () => {
  const first = await call("listSessions", { filter: { tags: ["archived-crew-100"], limit: 5 } });
  const { read } = await rowsOf("listSessions");
  const second = await call("listSessions", {
    filter: { tags: ["archived-crew-100"], limit: 5, after: first.nextCursor },
  });
  await rowsOf("listSessions");

  const ids = [first, second].map(({ sessions }) =>
    (sessions as { sessionId: string }[]).map(({ sessionId }) => sessionId),
  );
  assert.deepEqual(ids, [
    ["archived-807", "archived-806", "archived-805", "archived-804", "archived-803"],
    ["archived-802", "archived-801", "archived-800"],
  ]);
  assert.deepEqual([first.total, second.total, second.nextCursor], [8, 8, null]);
  assert.ok(read > 0 && read <= 200, `a list by tag read ${read} rows`);
});

const heldSignIn = async (): Promise<() => Promise<{ read: number; written: number }>> => {
  const asked = once(requests, "/api/vibe/sign-in");
  const signedIn = call("startMistralSignIn", {
    principalId: "principal",
    input: { secretSetId: "set" },
    now: Date.now(),
  });
  const [mistral] = await asked;
  return async () => {
    mistral.end(
      JSON.stringify({
        process_id: "process",
        sign_in_url: `${origin}/vibe/sign-in/process`,
        poll_url: `${origin}/api/vibe/sign-in/process`,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      }),
    );
    await signedIn;
    return rowsOf("startMistralSignIn");
  };
};

test("operations that interleave and finish in the order they started each report their own rows", async () => {
  await store("INSERT INTO secret_sets (secret_set_id, name, created_at, updated_at) VALUES ('set', 'set', 1, 1)");
  const finishWarmUp = await heldSignIn();
  await finishWarmUp();
  const finishAlone = await heldSignIn();
  const alone = await finishAlone();

  const finishFirst = await heldSignIn();
  const finishSecond = await heldSignIn();
  const first = await finishFirst();
  const second = await finishSecond();

  assert.ok(alone.read > 0, `a sign-in reads its secret set and reported ${alone.read} rows read`);
  assert.ok(alone.written >= 2, `a sign-in stores two rows and reported ${alone.written}`);
  assert.deepEqual({ first, second }, { first: alone, second: alone });
});

test("a push delivery reports its rows once it has stored the outcome of its request", async () => {
  await storeOldSession("running-1");
  const now = Date.now();
  await call("createPushSubscription", {
    principalId: "principal",
    subscription: {
      endpoint: "https://push.invalid/device",
      events: ["SubscriptionPaused"],
      keys: {
        p256dh: createECDH("prime256v1").generateKeys("base64url"),
        auth: randomBytes(16).toString("base64url"),
      },
    },
    now,
  });
  const { created } = await call("createSubscription", {
    subscription: {
      sessionId: "running-1",
      prompt: "prompt",
      goal: "goal",
      events: ["TurnCompleted"],
      crewTags: [],
      expiresAt: new Date(now + 3_600_000).toISOString(),
    },
    now,
  });
  const { subscriptionId } = (created as { subscription: { subscriptionId: string } }).subscription;
  await call("pauseSubscription", { subscriptionId, message: "paused", now });

  const delivery = await rowsOf("deliverPushes");
  const [stored] = await store("SELECT attempts FROM push_event_deliveries");
  assert.equal((stored as { attempts: number }).attempts, 1);
  assert.ok(delivery.written >= 2, `the delivery stored two updates and reported ${delivery.written} rows`);
});

test("a stored snapshot deletes the one it replaces, unless the old table still names it", async () => {
  await storeSessions("replacing", 2, "Idle", "Completed");
  const key = (index: number, snapshotSeq: number): string => `tenant/replacing-${index}/work/${snapshotSeq}`;
  for (const index of [1, 2]) {
    for (const snapshotSeq of [1, 2]) await env.STORE.put(key(index, snapshotSeq), "snapshot");
    const snapshot = { boxId: `box-replacing-${index}`, createdAt: 1 };
    const older = {
      ...snapshot,
      turnId: "turn",
      snapshotSeq: 1,
      storageKey: key(index, 1),
      sizeBytes: 8,
      updatedAt: 1,
    };
    const asked = { ...snapshot, snapshotId: `new-${index}`, snapshotSeq: 2, storageKey: key(index, 2) };
    await store(`
      UPDATE turn_records SET is_open = 1, details = json_set(details, '$.snapshotRequests', json('${JSON.stringify([asked])}'))
      WHERE session_id = 'replacing-${index}'`);
    await store(`
      UPDATE session_records SET details = json_set(details, '$.openTurnIds', json_array(last_turn_id),
        '$.snapshots', json('${JSON.stringify([{ snapshotId: `old-${index}`, ...older }])}'))
      WHERE session_id = 'replacing-${index}'`);
  }
  await storeOldSession("replacing-1");
  await store(`
    INSERT INTO snapshots (snapshot_id, session_id, box_id, turn_id, snapshot_seq, storage_key, size_bytes, created_at, updated_at)
    VALUES ('old-1', 'replacing-1', 'box-replacing-1', 'turn', 1, '${key(1, 1)}', 8, 1, 1)`);

  for (const index of [1, 2]) {
    const message = { type: "SnapshotDone", snapshotId: `new-${index}`, sizeBytes: 8, digest: "0".repeat(64) };
    await call("hostMessage", { hostId: "host", message });
  }
  const stored = await env.STORE.list({ prefix: "tenant/replacing-" });
  assert.deepEqual(
    stored.objects.map((object) => object.key),
    [key(1, 1), key(1, 2), key(2, 2)],
  );
});
