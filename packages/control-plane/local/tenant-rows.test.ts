import assert from "node:assert/strict";
import { createECDH, generateKeyPairSync, randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { after, before, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { D1Database, D1PreparedStatement, D1Result } from "@cloudflare/workers-types/index.ts";
import { TenantApiProtocol } from "@tumpel/schemas";
import { createTestHarness, unstable_readConfig } from "wrangler";
import { sha256Hex } from "../src/crypto.ts";
import { CLAUDE_CODE_VERSION } from "../src/harness-catalog.ts";
import { CURRENT_RELEASE_KEY } from "../src/releases.ts";
import { emptySessionDetails, emptyTurnDetails } from "../src/tenant-records.ts";
import { dropRoutes } from "../src/trigger-routes.ts";
import type { DueWork } from "../src/work.ts";
import { localRelease } from "./release.ts";
import { supervisorApiAt } from "./supervisor-api.ts";

type TenantAnswer = { result: Record<string, unknown> };
type TenantStub = {
  handle(request: object): Promise<TenantAnswer>;
  refuseNextDelete(): Promise<void>;
  refuseDeletions(refuse: boolean): Promise<void>;
  due(work: DueWork, dueAt: string, lastTry: boolean): Promise<void>;
  nextDeletion(storageKey: string): Promise<void>;
  deleteTriggerInNextStart(triggerId: string): Promise<void>;
};
type LocalEnv = {
  DB: D1Database;
  STORE: {
    put(key: string, value: string): Promise<unknown>;
    list(options: { prefix: string }): Promise<{ objects: { key: string }[] }>;
  };
  RELEASES: { put(key: string, value: Uint8Array): Promise<unknown> };
  TENANT: { getByName(name: string): TenantStub };
};
type Point = { blobs: [metric: string, dimensions: string]; doubles: [value: number] };

const DUE = new Date(1).toISOString();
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
const root = fileURLToPath(new URL("..", import.meta.url));
const config = unstable_readConfig({ config: `${root}/wrangler.jsonc` });
const harness = createTestHarness({
  root,
  workers: [
    {
      config: {
        ...config,
        main: "local/refusing-store-worker.ts",
        triggers: { crons: [] },
        analytics_engine_datasets: [],
        services: [...config.services, { binding: "METRICS", service: "metrics-recorder" }],
        vars: {
          ...config.vars,
          API_ORIGIN: "http://api.localhost",
          DASHBOARD_ORIGIN: "http://dashboard.localhost",
          MISTRAL_CONSOLE_ORIGIN: origin,
          R2_ACCOUNT_ID: "account",
          R2_ACCESS_KEY_ID: "key",
          R2_SECRET_ACCESS_KEY: "secret",
          SECRETS_KEK: randomBytes(32).toString("base64"),
          VAPID_PUBLIC_KEY: vapid.publicKey.subarray(-65).toString("base64url"),
          VAPID_PRIVATE_KEY: vapid.privateKey,
          VAPID_SUBJECT: "mailto:push@localhost",
        },
      },
    },
    {
      config: {
        name: "metrics-recorder",
        main: "local/metrics-recorder.ts",
        compatibility_date: "2026-10-01",
        vars: { RECORDER_ORIGIN: origin },
      },
    },
    supervisorApiAt(),
    { configPath: "../clock/wrangler.jsonc" },
    { configPath: "../work/wrangler.jsonc", vars: { TRIES: 1 } },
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

const TURN_COLUMNS =
  "turn_id, session_id, is_open, state, phase, phase_at, unheld_heartbeats, host_id, box_id, line_count, created_at, updated_at, prompt, details";

const storeSessions = async (
  prefix: string,
  count: number,
  state: string,
  turnState: keyof typeof LAST_TURNS,
  hostId = "host",
): Promise<void> => {
  const { isOpen, phase, last } = LAST_TURNS[turnState];
  await store(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count}),
      named AS (SELECT i, '${prefix}-' || i AS session_id FROM n)
    INSERT INTO session_records
    SELECT session_id, ${state === "Archived" ? 0 : 1}, '${state}', i, 'principal', 'persona', 'https://github.com/a/b', 'ClaudeCode',
      '1', 'model', '${hostId}', 'box-' || session_id, 4096, 20480, 0, 0, 'turn-' || session_id, '${last}', i, i, i,
      json_set('${DETAILS}', '$.newestTurnId', 'turn-' || session_id,
        '$.openTurnIds', ${isOpen === 1 ? "json_array('turn-' || session_id)" : "json_array()"},
        '$.tags', json_array('${prefix}-crew-' || (i / 8))), '{}', '{}', '{}', ''
    FROM named`);
  await store(`
    INSERT INTO session_record_tags (tag, session_id)
    SELECT json_extract(details, '$.tags[0]'), session_id FROM session_records WHERE session_id LIKE '${prefix}-%'`);
  await store(`
    INSERT INTO turn_records (${TURN_COLUMNS})
    SELECT last_turn_id, session_id, ${isOpen}, '${turnState}', '${phase}', created_at, 0, host_id, box_id, 0, created_at, updated_at,
      'prompt', '${TURN_DETAILS}'
    FROM session_records WHERE session_id LIKE '${prefix}-%'`);
  if (turnState === "Running")
    await env.DB.prepare(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
      INSERT INTO turn_transcripts (turn_id, tenant_id, host_id, session_id, harness, is_open, first_line_seq, last_line_seq, file_count, outcome, updated_at)
      SELECT 'turn-${prefix}-' || i, 'tenant', '${hostId}', '${prefix}-' || i, 'ClaudeCode', 1, 1, 0, 0, '{"cost":"None"}', 1 FROM n`).run();
};

const subscribe = async (sessionId: string, event: string, crewTags: string[]): Promise<string> => {
  const now = Date.now();
  const expiresAt = new Date(now + 3_600_000).toISOString();
  const subscription = { sessionId, prompt: "prompt", goal: "goal", events: [event], crewTags, expiresAt };
  const { created } = await call("createSubscription", { subscription, now });
  return (created as { subscription: { subscriptionId: string } }).subscription.subscriptionId;
};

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
     SELECT value, 50, 65, 65536, 65536, 60000, 2000000, 0, 1, ${Date.now() + 3_600_000}, 1, 1 FROM json_each('["host", "other-host"]')`,
  );
  await store(`
    INSERT INTO personas (persona_id, tenant_id, name, harness, tumpel_mcp, created_at, updated_at)
    VALUES ('persona', 'tenant', 'persona', 'ClaudeCode', 1, 1, 1)`);
  await storeSessions("archived", ARCHIVED, "Archived", "Completed");
  await storeSessions("running", HELD, "Running", "Running");
  await storeSessions("elsewhere", ELSEWHERE, "Running", "Running", "other-host");
});

after(async () => {
  await harness.close();
  server.close();
});

test("a suspend writes its session twice and one event, and an archive writes its session, its place in the three indexes of closed sessions, one event, the box to discard, the snapshots to delete and the time it takes back from the clock", async () => {
  await storeSessions("suspending", 1, "Idle", "Completed");
  const snapshot = {
    snapshotId: "kept",
    boxId: "box-suspending-1",
    turnId: "turn-suspending-1",
    snapshotSeq: 1,
    storageKey: "tenant/suspending-1/work/1",
    sizeBytes: 8,
    createdAt: 1,
    updatedAt: 1,
  };
  await store(`
    UPDATE session_records SET details = json_set(details, '$.snapshots', json('${JSON.stringify([snapshot])}'),
      '$.due', json_object('step', 'Suspend', 'dueAt', 1))
    WHERE session_id = 'suspending-1'`);
  await subscribe("elsewhere-1", "TurnCompleted", []);
  await env.TENANT.getByName("tenant").due({ type: "SessionStepDue", sessionId: "suspending-1" }, DUE, false);
  const due = await rowsOf("due");
  await call("hostMessage", {
    hostId: "host",
    message: { type: "BoxSuspended", sessionId: "suspending-1", boxId: "box-suspending-1", diskBytes: 4096 },
  });
  const suspended = await rowsOf("hostMessage");
  await call("archiveSession", { sessionId: "suspending-1", now: Date.now() });
  const archived = await rowsOf("archiveSession");
  const event = 1;
  const suspend = 1 + 1 + event;
  const session = 1;
  const closedIndexes = 3;
  const discard = 1;
  const queuedDeletion = 2;
  const clock = 1;
  assert.equal(due.written + suspended.written, suspend);
  assert.equal(archived.written, session + closedIndexes + event + discard + queuedDeletion + clock);
  points.length = 0;
});

test("the personas ordered by last use read the open sessions and one archived session each", async () => {
  await store("INSERT INTO secret_sets (secret_set_id, name, created_at, updated_at) VALUES ('used', 'used', 1, 1)");
  await store("INSERT INTO persona_secret_sets (persona_id, secret_set_id) VALUES ('persona', 'used')");
  const { personas } = await call("listPersonas", { order: "LastUsedDescending" });
  const { read } = await rowsOf("listPersonas");
  assert.equal((personas as { lastUsedAt: number }[])[0]?.lastUsedAt, ARCHIVED);
  assert.ok(read <= 200, `the personas read ${read} rows`);
  await store("DELETE FROM persona_secret_sets");
  await store("DELETE FROM secret_sets");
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

test("a change of a session's memory writes one row, and the same change again writes none", async () => {
  const written: number[] = [];
  for (const boxMemoryMib of [6144, 6144]) {
    await call("patchSession", { sessionId: "running-1", patch: { boxMemoryMib } });
    written.push((await rowsOf("patchSession")).written);
  }
  assert.deepEqual(written, [1, 0]);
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

test("a list without its total reads the open sessions and its page, and answers the page of the list with it", async () => {
  const { total, ...counted } = await call("listSessions", { filter: { limit: 20 } });
  const { read: all } = await rowsOf("listSessions");
  const { total: left, ...page } = await call("listSessions", { filter: { limit: 20, withTotal: false } });
  const { read } = await rowsOf("listSessions");
  assert.deepEqual([page, left, typeof total], [counted, null, "number"]);
  assert.ok(read <= 200 && all > ARCHIVED, `a list without its total read ${read} rows, with it ${all}`);
});

test("a list without its total reads no archived session for another state or without the archived ones, and one page of them by creation time or name", async () => {
  for (const filter of [
    { state: "Idle" },
    { archived: false },
    { archived: false, withTotal: true },
    { order: "CreatedAscending" },
    { order: "CreatedDescending" },
    { order: "NameAscending" },
    { order: "NameDescending" },
  ]) {
    await call("listSessions", { filter: { limit: 20, withTotal: false, ...filter } });
    const { read } = await rowsOf("listSessions");
    assert.ok(read > 0 && read <= 250, `a list by ${JSON.stringify(filter)} read ${read} rows`);
  }
});

test("a list of the failed sessions reads at most one row more for each of them than a search", async () => {
  const failedOnes = "session_id IN (SELECT 'archived-' || value FROM json_each('[11, 12, 13, 14, 15]'))";
  await store(`UPDATE session_records SET last_turn_state = 'Failed', title = 'broken' WHERE ${failedOnes}`);
  await store(`UPDATE turn_records SET state = 'Failed', details = json_set(details, '$.failure',
    json_object('reason', 'HarnessExited', 'detail', 'ended', 'failedAt', '2026-12-30T00:00:00Z', 'createdAt', 1, 'offered', json('true'))) WHERE ${failedOnes}`);
  const list = async (filter: object): Promise<{ total: unknown; read: number }> => {
    const { total } = await call("listSessions", { filter: { limit: 20, ...filter } });
    return { total, read: (await rowsOf("listSessions")).read };
  };
  for (const withTotal of [true, false]) {
    const searched = await list({ search: "broken", withTotal });
    const failed = await list({ failed: true, withTotal });
    assert.deepEqual([searched.total, failed.total], withTotal ? [5, 5] : [null, null]);
    assert.ok(failed.read <= searched.read + 5, `failed read ${failed.read} rows, a search ${searched.read}`);
  }
  await store(`UPDATE session_records SET last_turn_state = 'Completed', title = '' WHERE ${failedOnes}`);
  await store(
    `UPDATE turn_records SET state = 'Completed', details = json_remove(details, '$.failure') WHERE ${failedOnes}`,
  );
});

test("a report writes one row, also when it replaces one", async () => {
  points.length = 0;
  const subscriptionId = await subscribe("running-5", "TurnFailed", []);
  const tasks = Array.from({ length: 50 }, (_, at) => ({ title: `Task ${at}`, state: "Open" }));
  const written: number[] = [];
  for (const title of ["First", "Second"]) {
    await call("reportSubscription", { subscriptionId, report: { title, tasks }, now: Date.now() });
    written.push((await rowsOf("reportSubscription")).written);
  }
  assert.deepEqual(written, [1, 1]);
  await call("deleteSubscription", { subscriptionId, now: Date.now() });
  points.length = 0;
});

test("a read of one session and a list read the running turn of each once", async () => {
  await call("getSession", { sessionId: "running-1" });
  const { read: one } = await rowsOf("getSession");
  await call("listSessions", { filter: { tags: ["running-crew-0"], limit: 20, withTotal: false } });
  const { read: listed } = await rowsOf("listSessions");
  assert.ok(one <= 9 && listed <= 134, `one session read ${one} rows, a list of 7 running ones ${listed}`);
});

test("a list by name pages through named and archived sessions in both directions and repeats none", async () => {
  await storeSessions("named", 6, "Idle", "Completed");
  await store(`
    UPDATE session_records SET details = json_set(details, '$.name', 'calm ' || substr('fedcba', created_at, 1), '$.tags', json_array('named'))
    WHERE session_id LIKE 'named-%'`);
  await store(
    "UPDATE session_records SET is_open = 0, state = 'Archived' WHERE session_id IN ('named-2', 'named-4', 'named-6')",
  );
  await store(
    "INSERT INTO session_record_tags (tag, session_id) SELECT 'named', session_id FROM session_records WHERE session_id LIKE 'named-%'",
  );
  const listed = async (order: string): Promise<string[]> => {
    const rows: string[] = [];
    let after: unknown;
    do {
      const filter = { tags: ["named"], order, limit: 1, withTotal: false, after };
      const { sessions, nextCursor } = await call("listSessions", { filter });
      await rowsOf("listSessions");
      rows.push(
        ...(sessions as { sessionId: string; name: string }[]).map(({ sessionId, name }) => `${sessionId} ${name}`),
      );
      after = nextCursor ?? undefined;
    } while (after !== undefined);
    return rows;
  };
  const live = ["named-5 calm b", "named-3 calm d", "named-1 calm f"];
  const archived = ["named-2 calm e", "named-4 calm c", "named-6 calm a"];
  const ascending = [...live, ...archived];
  assert.deepEqual(await listed("NameAscending"), ascending);
  assert.deepEqual(await listed("NameDescending"), ascending.toReversed());
  await store("DELETE FROM session_records WHERE session_id LIKE 'named-%'");
});

test("statuses by tag read four rows per open session, not the archived sessions with that tag", async () => {
  await store("INSERT INTO session_record_tags (tag, session_id) SELECT 'shared', session_id FROM session_records");
  const pages = [await call("listSessionStatuses", { tag: ["shared", "running-crew-1"], limit: 5 })];
  const { read, written } = await rowsOf("listSessionStatuses");
  pages.push(
    await call("listSessionStatuses", { tag: ["shared", "running-crew-1"], limit: 5, after: pages[0]?.nextCursor }),
  );
  await rowsOf("listSessionStatuses");

  const filter = { tags: ["running-crew-1"], order: "CreatedDescending", limit: 7 };
  const { sessions } = await call("listSessions", { filter });
  await rowsOf("listSessions");
  assert.deepEqual(
    pages.map(({ items }) => (items as unknown[]).length),
    [5, 2],
  );
  assert.deepEqual(
    pages
      .flatMap(
        ({ items }) => items as { sessionId: string; state: string; lastTurn: { turnId: string; state: string } }[],
      )
      .map(({ sessionId, state, lastTurn }) => [sessionId, state, lastTurn.turnId, lastTurn.state]),
    (sessions as { sessionId: string; state: string; lastTurnId: string; lastTurnState: string }[]).map((session) => [
      session.sessionId,
      session.state,
      session.lastTurnId,
      session.lastTurnState,
    ]),
  );
  assert.equal(pages[1]?.nextCursor, null);
  assert.equal(written, 0);
  assert.ok(read <= 4 * (HELD + ELSEWHERE), `statuses read ${read} rows`);
});

test("a list in ascending order pages through the open sessions and repeats none", async () => {
  const filter = { tags: ["running-crew-0"], order: "CreatedAscending", limit: 4 };
  const pages: string[][] = [];
  let after: unknown;
  do {
    const { sessions, nextCursor } = await call("listSessions", { filter: { ...filter, after } });
    await rowsOf("listSessions");
    pages.push((sessions as { sessionId: string }[]).map(({ sessionId }) => sessionId));
    after = nextCursor ?? undefined;
  } while (after !== undefined);
  assert.deepEqual(pages, [
    ["running-1", "running-2", "running-3", "running-4"],
    ["running-5", "running-6", "running-7"],
  ]);
});

test("an operation reads the open subscriptions, not the ended ones, and expires a paused one", async () => {
  const details = {
    events: ["TurnCompleted"],
    crewTags: [],
    pause: { reason: { kind: "ByRequest", message: "paused" }, pausedAt: "2026-01-01T00:00:00Z" },
    crewFailuresInARow: 0,
    deliveryFailuresInARow: 0,
    startRefusalsInARow: 0,
  };
  await store(`
    INSERT INTO subscription_records
    SELECT 'subscription-' || session_id, session_id, NULL, iif(state = 'Archived', 'Ended', 'Paused'), 0, '2026-01-01T00:00:00Z', 1, 1,
      'prompt', 'goal', '${JSON.stringify(details)}', 0, ''
    FROM session_records WHERE session_id = 'running-1' OR (session_id LIKE 'archived-%' AND created_at <= 200)`);

  const { subscription } = await call("getSubscription", { subscriptionId: "subscription-running-1" });
  await call("readSubscriptionSettings", {});
  const { read } = await rowsOf("readSubscriptionSettings");

  const { state, reason } = subscription as { state: string; reason: string };
  assert.deepEqual({ state, reason }, { state: "Ended", reason: "Expired" });
  assert.ok(read > 0 && read <= 20, `an operation with no open subscription read ${read} rows`);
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

test("a push that fails is not sent again, and reports its rows once it has stored the outcome", async () => {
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
  const subscriptionId = await subscribe("running-1", "TurnCompleted", []);
  await call("pauseSubscription", {
    subscriptionId,
    message: "paused",
    now,
    caller: { kind: "Person", principalId: "principal" },
  });

  const delivery = await rowsOf("outsideCallEnded");
  assert.deepEqual(await store("SELECT event_id FROM push_event_deliveries"), []);
  assert.ok(delivery.written >= 2, `the delivery stored its failure and reported ${delivery.written} rows`);
});

test("a session that fails is pushed to the person who started it", async () => {
  const now = Date.now();
  const endpoint = "https://push.invalid/failed-session";
  await call("createPushSubscription", {
    principalId: "principal",
    subscription: {
      endpoint,
      events: ["SessionFailed"],
      keys: {
        p256dh: createECDH("prime256v1").generateKeys("base64url"),
        auth: randomBytes(16).toString("base64url"),
      },
    },
    now,
  });
  await storeSessions("lost", 1, "Idle", "Completed", "lost-host");
  await call("revokeHost", {
    hostId: "lost-host",
    hostName: "lost-host",
    drainUntil: now,
    alreadyRevoked: true,
    now,
  });

  await rowsOf("outsideCallEnded");
  const [failed] = await store(`
    SELECT count(*) AS pushes FROM push_delivery_failures
    JOIN push_subscriptions USING (push_subscription_id) WHERE endpoint = '${endpoint}'`);
  assert.deepEqual(failed, { pushes: 1 });
});

test("changes to different secret sets of a prebuild configuration at the same moment all hold, each writes its own row, and a repeat writes none", async () => {
  const token = "a".repeat(43);
  for (const statement of [
    "INSERT INTO principals (principal_id, email, created_at, updated_at) VALUES ('owner', 'owner@example.com', 1, 1)",
    "INSERT INTO memberships (tenant_id, principal_id, role, created_at) VALUES ('tenant', 'owner', 'Owner', 1)",
    `INSERT INTO devices (device_id, token_sha256, tenant_id, principal_id, name, created_at, last_used_at)
     VALUES ('device', '${await sha256Hex(token)}', 'tenant', 'owner', 'device', 1, 1)`,
  ])
    await env.DB.prepare(statement).run();
  await store(`
    INSERT INTO prebuild_configurations (prebuild_configuration_id, repository, branch, automatic_builds, rebuild_on_base_image_change,
      state, failed_builds, principal_id, onboarded_at, created_at, updated_at)
    VALUES ('configuration', 'https://github.com/a/b', 'main', 0, 0, 'Inactive', 0, 'owner', '2026-01-01T00:00:00Z', 1, 1)`);
  await store(`
    INSERT INTO secret_sets (secret_set_id, name, created_at, updated_at)
    SELECT value, value, 1, 1 FROM json_each('["old-1", "old-2", "old-3", "kept", "new-1", "new-2", "new-3"]')`);
  await store(`
    INSERT INTO prebuild_configuration_secret_sets
    SELECT 'configuration', value, key FROM json_each('["old-1", "old-2", "old-3", "kept"]')`);
  const change = async (method: "PUT" | "DELETE", secretSetId: string) => {
    const path = `/v1/prebuild-configurations/configuration/secret-sets/${secretSetId}`;
    const answer = await worker.fetch(path, { method, headers: { authorization: `Bearer ${token}` } });
    return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
  };
  const read = async () =>
    (await call("getPrebuildConfiguration", { prebuildConfigurationId: "configuration" })).prebuildConfiguration as {
      secretSetIds: string[];
    };
  const attached = async (): Promise<number> => (await rowsOf("attachPrebuildConfigurationSecretSet")).written;
  const detached = async (): Promise<number> => (await rowsOf("detachPrebuildConfigurationSecretSet")).written;

  const answers = await Promise.all(
    [1, 2, 3].flatMap((set) => [change("DELETE", `old-${set}`), change("PUT", `new-${set}`)]),
  );
  assert.deepEqual(
    answers.map(({ status }) => status),
    Array(6).fill(200),
  );
  const changed = await read();
  assert.equal(changed.secretSetIds[0], "kept");
  assert.deepEqual(changed.secretSetIds.toSorted(), ["kept", "new-1", "new-2", "new-3"]);
  for (let each = 0; each < 3; each += 1) assert.deepEqual([await attached(), await detached()], [4, 2]);

  await call("updatePrebuildSettings", { patch: { maxSecretSets: 4 }, now: Date.now() });
  assert.deepEqual(await change("PUT", "kept"), { status: 200, body: changed });
  assert.deepEqual(await change("DELETE", "old-1"), { status: 200, body: changed });
  const refused = await change("PUT", "old-1");
  assert.deepEqual([refused.status, refused.body.code], [400, "InvalidRequest"]);
  assert.deepEqual([await attached(), await detached(), await attached()], [0, 0, 0]);
  assert.equal((await change("PUT", "%zz")).status, 400);
  assert.deepEqual(await read(), changed);
});

test("a stored snapshot deletes the one it replaces", async () => {
  await storeSessions("replacing", 1, "Idle", "Completed");
  const key = (snapshotSeq: number): string => `tenant/replacing-1/work/${snapshotSeq}`;
  for (const snapshotSeq of [1, 2]) await env.STORE.put(key(snapshotSeq), "snapshot");
  const snapshot = { boxId: "box-replacing-1", createdAt: 1 };
  const older = { ...snapshot, snapshotId: "old", turnId: "turn", snapshotSeq: 1, storageKey: key(1), sizeBytes: 8 };
  const asked = { ...snapshot, snapshotId: "new", snapshotSeq: 2, storageKey: key(2) };
  await store(`
    UPDATE turn_records SET is_open = 1, details = json_set(details, '$.snapshotRequests', json('${JSON.stringify([asked])}'))
    WHERE session_id = 'replacing-1'`);
  await store(`
    UPDATE session_records SET details = json_set(details, '$.openTurnIds', json_array(last_turn_id),
      '$.snapshots', json('${JSON.stringify([{ ...older, updatedAt: 1 }])}'))
    WHERE session_id = 'replacing-1'`);

  const message = { type: "SnapshotDone", snapshotId: "new", sizeBytes: 8, digest: "0".repeat(64) };
  await call("hostMessage", { hostId: "host", message });
  await rowsOf("hostMessage");
  const { objects } = await env.STORE.list({ prefix: "tenant/replacing-" });
  assert.deepEqual(
    objects.map((object) => object.key),
    [key(2)],
  );
});

test("the packs of old snapshots stay while a session still wakes from one", async () => {
  await storeSessions("packed", 2, "Suspended", "Completed");
  for (const index of [1, 2]) {
    const storageKey = `tenant/packed-${index}/snapshots/1`;
    const snapshot = { snapshotId: `packed-${index}`, boxId: "box", turnId: "turn", snapshotSeq: 1, storageKey };
    await env.STORE.put(storageKey, "snapshot");
    await store(`
      UPDATE session_records SET details = json_set(details, '$.snapshots',
        json('${JSON.stringify([{ ...snapshot, sizeBytes: 8, createdAt: 1, updatedAt: 1 }])}'))
      WHERE session_id = 'packed-${index}'`);
  }
  await env.STORE.put("tenant/packs/one", "pack");
  const packsAfterArchive = async (sessionId: string): Promise<string[]> => {
    const handled = env.TENANT.getByName("tenant").nextDeletion("tenant/packs/");
    await call("archiveSession", { sessionId, now: Date.now() });
    await handled;
    return (await env.STORE.list({ prefix: "tenant/packs/" })).objects.map(({ key }) => key);
  };

  assert.deepEqual(await packsAfterArchive("packed-1"), ["tenant/packs/one"]);
  assert.deepEqual(await packsAfterArchive("packed-2"), []);
});

test("a snapshot whose replaced object is still there deletes it when the host answers again", async () => {
  await storeSessions("repeated", 1, "Idle", "Completed");
  const [replaced, stored] = [1, 2].map((snapshotSeq) => ({
    snapshotId: `repeated-${snapshotSeq}`,
    boxId: "box-repeated-1",
    turnId: "turn-repeated-1",
    snapshotSeq,
    storageKey: `tenant/repeated-1/work/${snapshotSeq}`,
    sizeBytes: 8,
    createdAt: 1,
    updatedAt: 1,
    replaced: snapshotSeq === 1,
  }));
  await env.STORE.put("tenant/repeated-1/work/1", "snapshot");
  await env.STORE.put("tenant/repeated-1/work/2", "snapshot");
  await store(`
    UPDATE session_records SET details = json_set(details, '$.snapshots', json('${JSON.stringify([replaced, stored])}'))
    WHERE session_id = 'repeated-1'`);

  const message = { type: "SnapshotDone", snapshotId: "repeated-2", sizeBytes: 8, digest: "0".repeat(64) };
  await call("hostMessage", { hostId: "host", message });
  await rowsOf("hostMessage");
  const { objects } = await env.STORE.list({ prefix: "tenant/repeated-1/" });
  assert.deepEqual(
    objects.map(({ key }) => key),
    ["tenant/repeated-1/work/2"],
  );
});

test("a stopped session is archived at the due time it holds, however long ago it stopped", async () => {
  await storeSessions("resting", 2, "Stopped", "Completed");
  const inAnHour = Date.now() + 3_600_000;
  for (const [sessionId, dueAt] of Object.entries({ "resting-1": 1, "resting-2": inAnHour }))
    await store(`
      UPDATE session_records SET details = json_set(details, '$.due', json_object('step', 'Archive', 'dueAt', ${dueAt}))
      WHERE session_id = '${sessionId}'`);
  points.length = 0;
  for (const sessionId of ["resting-1", "resting-2"])
    await env.TENANT.getByName("tenant").due({ type: "SessionStepDue", sessionId }, DUE, false);
  assert.deepEqual(await store("SELECT session_id, state FROM session_records WHERE session_id LIKE 'resting-%'"), [
    { session_id: "resting-1", state: "Archived" },
    { session_id: "resting-2", state: "Stopped" },
  ]);
});

const drainHost = async (t: TestContext): Promise<void> => {
  await store("INSERT INTO host_drains VALUES ('host', 'host', 9999999999999, 'Stopped')");
  t.after(() => store("DELETE FROM host_drains WHERE host_id = 'host'"));
};

const failTurn = async (sessionId: string): Promise<number> => {
  const failure = { reason: "HarnessExited", detail: "the harness exited", failedAt: new Date().toISOString() };
  await call("hostMessage", {
    hostId: "host",
    message: { type: "TurnFailed", turnId: `turn-${sessionId}`, ...failure },
  });
  return (await rowsOf("hostMessage")).written;
};

test("a crew event writes one row for the wake it hands to the queue", async () => {
  await storeSessions("foreman", 1, "Running", "Running");
  await storeSessions("alone", 1, "Running", "Running");
  await storeSessions("crew", 1, "Running", "Running");
  await subscribe("foreman-1", "TurnFailed", ["crew-crew-0"]);

  const alone = await failTurn("alone-1");
  const delivering = await failTurn("crew-1");
  assert.equal(delivering - alone, 1);
  await rowsOf("wakeSubscription");
  points.length = 0;
});

const wakeOf = (name: string) => ({
  name,
  source: { kind: "GitHub", event: "status", conditions: [{ field: "state", values: ["success"] }] },
  sessionId: "running-2",
  personaId: "persona",
  prompt: "prompt",
});

test("a wake trigger writes two rows when it is created and four more than a send when it fires", async () => {
  const created: number[] = [];
  let triggerId = "";
  for (const name of ["status", "checks", "review"]) {
    const answer = await call("createTrigger", {
      trigger: wakeOf(name),
      principalId: "principal",
      caller: { kind: "Person", principalId: "principal" },
      now: Date.now(),
    });
    triggerId = (answer.created as { trigger: { triggerId: string } }).trigger.triggerId;
    created.push((await rowsOf("createTrigger")).written);
  }
  assert.deepEqual(created, [2, 2, 2]);

  const fire = async (deliveryId: string): Promise<{ kind: unknown; written: number }> => {
    const { fired } = await call("triggerFired", {
      triggerId,
      deliveryId,
      fired: { kind: "Matched", prompt: "prompt", repository: "https://github.com/a/b" },
      now: Date.now(),
    });
    return { kind: (fired as { kind: string }).kind, written: (await rowsOf("triggerFired")).written };
  };
  const send = 2;
  assert.deepEqual(await fire("first"), { kind: "Sent", written: 4 + send });
  assert.deepEqual(await fire("second"), { kind: "NotFound", written: 0 });
});

test("a delivery starts one session while its trigger lives, none once it is deleted, and its record goes with the trigger", async () => {
  const startOf = (name: string): object => ({ ...wakeOf(name), sessionId: undefined });
  const create = async (trigger: object): Promise<string> => {
    const caller = { kind: "Person", principalId: "principal" };
    const answer = await call("createTrigger", { trigger, principalId: "principal", caller, now: Date.now() });
    return (answer.created as { trigger: { triggerId: string } }).trigger.triggerId;
  };
  const fire = async (triggerId: string, deliveryId: string, now: number): Promise<string> => {
    const matched = { kind: "Matched", prompt: "prompt", repository: "https://github.com/a/b" };
    const { fired } = await call("triggerFired", { triggerId, deliveryId, fired: matched, now });
    return (fired as { kind: string }).kind;
  };
  const { written } = await call("createSecretSet", {
    caller: { kind: "Person", principalId: "principal" },
    secretSet: {
      name: "starts",
      secrets: [{ kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: "sk-ant-local" }],
    },
    githubUser: null,
    now: Date.now(),
  });
  const { secretSetId } = (written as { value: { secretSetId: string } }).value;
  await store(`INSERT INTO persona_secret_sets (persona_id, secret_set_id) VALUES ('persona', '${secretSetId}')`);
  const [push, status] = [await create(startOf("push")), await create(startOf("status-start"))];
  const deleted = await create(startOf("deleted while it fires"));
  const at = new Date(Date.now() + 3_600_000).toISOString();
  const source = { kind: "Schedule", when: { kind: "At", at }, repository: "https://github.com/a/b" };
  const once = await create({ ...startOf("once"), source });

  assert.deepEqual(
    [
      await fire(push, "one", Date.now()),
      await fire(push, "one", Date.now()),
      await fire(status, "two", Date.now()),
      await fire(once, at, Date.parse(at)),
    ],
    ["Started", "Repeated", "Started", "Started"],
  );
  await env.TENANT.getByName("tenant").deleteTriggerInNextStart(deleted);
  const releaseReadAgain = Date.parse(at) + 3_600_000;
  assert.equal(await fire(deleted, "three", releaseReadAgain), "NotFound");
  await call("deleteTrigger", { triggerId: status, now: Date.now() });
  assert.deepEqual(await store("SELECT * FROM trigger_firings"), [{ trigger_id: push, delivery_id: "one" }]);
});

test("a subscription of a queued session writes its row and an index entry, and adds no read to another operation", async () => {
  points.length = 0;
  const { written: secrets } = await call("createSecretSet", {
    caller: { kind: "Person", principalId: "principal" },
    secretSet: {
      name: "queued",
      secrets: [{ kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: "sk-ant-local" }],
    },
    githubUser: null,
    now: Date.now(),
  });
  const { secretSetId } = (secrets as { value: { secretSetId: string } }).value;
  await store(`
    INSERT INTO personas (persona_id, tenant_id, name, harness, tumpel_mcp, created_at, updated_at)
    VALUES ('queued', 'tenant', 'queued', 'ClaudeCode', 1, 1, 1)`);
  await store(`INSERT INTO persona_secret_sets (persona_id, secret_set_id) VALUES ('queued', '${secretSetId}')`);
  const { started } = await call("startSession", {
    input: {
      principalId: "principal",
      startedBy: { kind: "Person", principalId: "principal" },
      hosts: [],
      harness: "ClaudeCode",
      harnessVersion: CLAUDE_CODE_VERSION,
      endpoint: "http://api.localhost",
      start: { personaId: "queued", repository: "https://github.com/a/b", prompt: "prompt" },
    },
    now: Date.now(),
  });
  const { session } = (started as { started: { session: { sessionId: string; state: string } } }).started;
  assert.equal(session.state, "Queued");
  await call("readSubscriptionSettings", {});
  const before = await rowsOf("readSubscriptionSettings");
  await subscribe(session.sessionId, "TurnCompleted", []);
  const { written } = await rowsOf("createSubscription");
  await call("readSubscriptionSettings", {});
  const { read } = await rowsOf("readSubscriptionSettings");
  assert.deepEqual({ written, read }, { written: 2, read: before.read });
  await call("archiveSession", { sessionId: session.sessionId, now: Date.now() });
});

test("a set of wake triggers writes two rows per new one, two for the signal past the soft limit and four per dropped one, a repeat writes none and a refused one writes its wake name once", async () => {
  const sessionId = "running-4";
  const wake = (field: string) => ({
    source: {
      kind: "GitHub",
      event: "status",
      conditions: [
        { field, values: ["one", "two"] },
        { field: "state", values: ["success"] },
      ],
    },
    prompt: `read ${field}`,
  });
  let sets = 0;
  const set = async (wakeName: string, triggers: object[]) => {
    sets += 1;
    const answer = await call("setWakeTriggers", {
      sessionId,
      wakeName,
      triggers: triggers.map((trigger, index) => ({ ...trigger, triggerId: `wake-${sets}-${index + 1}` })),
      principalId: "principal",
      caller: { kind: "Turn", principalId: "principal", sessionId, turnId: "turn" },
      now: Date.now(),
    });
    const { read, written } = await rowsOf("setWakeTriggers");
    return { set: answer.set as { kind: string; triggers: { triggerId: string; name: string }[] }, read, written };
  };
  const first = await set("pr-1", ["sha", "context", "branch"].map(wake));
  assert.deepEqual(
    first.set.triggers.map(({ name }) => name),
    [1, 2, 3].map((place) => `wake-${sessionId}-pr-1-${place}`),
  );
  assert.equal(first.written, 6);
  assert.ok(first.read <= 47, `a set of three read ${first.read} rows`);

  const repeated = await set("pr-1", ["sha", "context", "branch"].map(wake));
  assert.deepEqual([repeated.set.triggers, repeated.written], [first.set.triggers, 0]);

  const fields = Array.from({ length: 10 }, (_, index) => wake(`field-${index}`));
  assert.equal((await set("pr-0", fields)).written, 20);
  assert.equal((await set("pr-9", fields)).written, 22);
  const refused = await set("pr-2", fields);
  const limit = { kind: "LimitReached", scope: "Session", held: 23, hard: 30, place: 8 };
  assert.deepEqual([refused.set, refused.written], [limit, 1]);
  assert.equal((await set("pr-2", fields)).written, 0);
  assert.equal((await set("pr-2", [])).written, 1);
  await set("pr-0", []);
  await set("pr-9", []);

  const replaced = await set("pr-1", ["sha", "label", "author"].map(wake));
  assert.deepEqual(replaced.set.triggers[0], first.set.triggers[0]);
  assert.equal(replaced.written, 12);
  assert.deepEqual((await call("listTriggers", { sessionId, order: "NameAscending" })).triggers, replaced.set.triggers);
  await rowsOf("listTriggers");

  await store(`
    UPDATE session_records SET details = json_set(details, '$.connectorIds', json_array('connector'))
    WHERE session_id = '${sessionId}'`);
  const connectorWake = (connectorId: string) => ({
    source: { kind: "Connector", connectorId, event: "issue.created", conditions: [] },
    prompt: "read it",
  });
  const unattached = await set("pr-3", [connectorWake("connector"), connectorWake("other")]);
  assert.deepEqual([unattached.set, unattached.written], [{ kind: "ConnectorNotAttached", place: 2 }, 0]);

  await store(`UPDATE wake_triggers SET name = 'wake-${sessionId}-pr-4-2' WHERE name = 'wake-${sessionId}-pr-1-3'`);
  const taken = await set("pr-4", ["sha", "label"].map(wake));
  assert.deepEqual([taken.set, taken.written], [{ kind: "NameTaken", place: 2 }, 0]);

  const emptied = await set("pr-1", []);
  assert.deepEqual([emptied.set.triggers, emptied.written], [[], 12]);
});

test("a turn stored without a sender names who started the session only when it is the first", async () => {
  await storeSessions("older", 1, "Idle", "Completed");
  const origin = { sessionId: "running-1", turnId: "turn-running-1" };
  await store(`
    UPDATE session_records SET details = json_set(details, '$.origin', json('${JSON.stringify(origin)}'))
    WHERE session_id = 'older-1'`);
  const senderNow = async (): Promise<unknown> =>
    ((await call("getTurn", { turnId: "turn-older-1" })) as { turn: { sender?: unknown } }).turn.sender;
  assert.deepEqual(await senderNow(), { kind: "Turn", ...origin });
  await store(`
    UPDATE turn_records SET details = json_set(details, '$.previousTurnId', 'turn-older-0') WHERE turn_id = 'turn-older-1'`);
  assert.equal(await senderNow(), undefined);
  points.length = 0;
});

test("the view of a session with 1,004 turns reads the newest and equals the first page of each list, however few carried credentials", async () => {
  await storeSessions("viewed", 2, "Idle", "Completed");
  for (const [sessionId, carriesEach] of [
    ["viewed-1", 1],
    ["viewed-2", 100],
  ] as const) {
    await store(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1003)
      INSERT INTO turn_records (${TURN_COLUMNS})
      SELECT '${sessionId}-' || i, session_id, 0, 'Completed', 'Ended', i, 0, host_id, box_id, 0, i, i, 'prompt',
        json_patch('${TURN_DETAILS}', json_object(
          'previousTurnId', iif(i > 1, '${sessionId}-' || (i - 1), NULL),
          'previousHandoverTurnId', iif(i > ${carriesEach}, '${sessionId}-' || ((i - 1) / ${carriesEach} * ${carriesEach}), NULL),
          'handovers', iif(i % ${carriesEach} = 0, json_array(json_object(
            'credentialHandoverId', '${sessionId}-handover-' || i, 'hostId', host_id, 'variableNames', json_array('TOKEN'),
            'createdAt', i, 'repositoryCredentialSource', 'None')), json_array())))
      FROM n, session_records WHERE session_id = '${sessionId}'`);
    await store(`
      UPDATE turn_records SET created_at = 1004, details = json_set(details, '$.previousTurnId', '${sessionId}-1003',
        '$.previousHandoverTurnId', '${sessionId}-' || (1003 / ${carriesEach} * ${carriesEach}))
      WHERE turn_id = 'turn-${sessionId}'`);
  }
  await store(`
    UPDATE session_records SET details = json_set(details,
      '$.stopFailures', (SELECT json_group_array(json_object('stopFailureId', 'failure-' || session_id, 'reason', 'NotAnswered',
        'detail', 'detail', 'failedAt', '2026-12-22T00:00:00.000Z', 'createdAt', created_at)) FROM session_records WHERE session_id LIKE 'running-%'))
    WHERE session_id = 'viewed-1'`);
  await store(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
    INSERT INTO wake_schedules
    SELECT 'schedule-' || i, iif(i > 2, 'archived-' || i, 'viewed-1'), 'schedule-' || i, 'Armed', '2030-01-01T00:00:00Z', i, i, json_object(
      'prompt', 'prompt', 'principalId', 'principal', 'personaId', 'persona', 'wakes', iif(i = 2, 'Handover', 'Session'),
      'when', json_object('kind', 'Cron', 'expression', '0 0 1 1 *', 'timeZone', 'UTC')), ''
    FROM n`);
  const viewed = async (sessionId: string) => {
    points.length = 0;
    const { view } = (await call("readSessionView", { sessionId })) as { view: Record<string, { items: unknown[] }> };
    const { read } = await rowsOf("readSessionView");
    assert.ok(read <= 150, `the view of ${sessionId} read ${read} rows`);
    return view;
  };
  const sessionId = "viewed-1";
  const view = await viewed(sessionId);
  const pages = {
    turns: await call("listTurns", { sessionId, limit: 20 }),
    snapshots: await call("listSnapshots", { sessionId, limit: 20 }),
    credentialHandovers: await call("listCredentialHandovers", { sessionId, limit: 20 }),
    stopFailures: await call("listStopFailures", { sessionId, limit: 20 }),
    triggers: await call("listTriggers", { sessionId, limit: 20 }),
  };
  for (const [name, { nextCursor, ...items }] of Object.entries(pages))
    assert.deepEqual(view[name], { items: Object.values(items)[0], nextCursor });
  assert.deepEqual(
    Object.values(view).map(({ items }) => items?.length),
    [undefined, 20, 0, 20, HELD, 1],
  );
  assert.equal((await viewed("viewed-2")).credentialHandovers?.items.length, 10);
  points.length = 0;
});

test("replacing trigger routes reads the dropped ones, not every route of the tenant", async () => {
  await env.DB.prepare(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
    INSERT INTO trigger_routes (trigger_id, tenant_id, source, event, updated_at) SELECT 'route-' || i, 'tenant', 'GitHub', 'status', 1 FROM n`).run();
  const results: D1Result[] = [];
  const batch = async (statements: D1PreparedStatement[]): Promise<D1Result[]> => {
    results.push(...(await env.DB.batch(statements)));
    return results;
  };
  const counted = { prepare: (query: string) => env.DB.prepare(query), batch } as D1Database;
  await dropRoutes(counted, "tenant", ["route-1", "route-2", "route-3"]);
  const left = await env.DB.prepare("SELECT count(*) AS routes FROM trigger_routes").first("routes");
  const read = results.reduce((rows, { meta }) => rows + meta.rows_read, 0);
  assert.equal(left, 97);
  assert.ok(read > 0 && read <= 40, `dropping three routes read ${read} rows`);
});

test("an archived session whose turn still waits does not keep its persona", async () => {
  await store(`
    INSERT INTO personas (persona_id, tenant_id, name, harness, created_at, updated_at)
    VALUES ('retired', 'tenant', 'retired', 'ClaudeCode', 1, 1)`);
  await storeSessions("left", 1, "Archived", "Offered");
  await store("UPDATE session_records SET is_open = 1, persona_id = 'retired' WHERE session_id = 'left-1'");
  assert.deepEqual((await call("deletePersona", { personaId: "retired" })).deleted, { kind: "Deleted" });
});

test("event ids keep rising after every older page expired, and readers go on by position", async () => {
  const expired = Array.from({ length: 100 }, (_, index) => ({
    eventId: 9_901 + index,
    createdAt: 1,
    payload: { event: "HostOnline", hostId: "host" },
  }));
  await store("DELETE FROM event_pages");
  await store(`INSERT INTO event_pages VALUES (9901, 10000, 1, '${JSON.stringify(expired)}')`);
  await storeSessions("paged", 2, "Stopped", "Completed");
  for (const sessionId of ["paged-1", "paged-2"]) await call("archiveSession", { sessionId, now: Date.now() });

  assert.deepEqual(await store("SELECT first_event_id, last_event_id FROM event_pages"), [
    { first_event_id: 10_001, last_event_id: 10_002 },
  ]);
  const filter = { events: [], sessionId: null, triggerId: null };
  const { listed } = await call("listEvents", { ...filter, afterEventId: 10_001 });
  const { page } = listed as { page: { events: { eventId: number }[]; lastEventId: number } };
  assert.deepEqual([page.events.map(({ eventId }) => eventId), page.lastEventId], [[10_002], 10_002]);
  assert.deepEqual((await call("listEvents", { ...filter, afterEventId: 9_999 })).listed, {
    kind: "CursorExpired",
    oldestEventId: 10_001,
  });
});

test("a page that holds expired events gives readers only the kept ones, and a filter only its own", async () => {
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const ages = [10, 6, 5, 2];
  const page = ages.map((age, index) => ({
    eventId: 20_001 + index,
    createdAt: now - age * day,
    payload: { event: "SessionStopped", sessionId: `paged-${(index % 2) + 1}` },
    sessionId: `paged-${(index % 2) + 1}`,
    tags: [],
  }));
  await store("DELETE FROM event_pages");
  await store(`INSERT INTO event_pages VALUES (20001, 20004, ${now - 2 * day}, '${JSON.stringify(page)}')`);

  const filter = { events: [], sessionId: null, triggerId: null };
  const read = async (input: object): Promise<number[]> => {
    const { listed } = await call("listEvents", { ...filter, afterEventId: 20_001, ...input });
    return (listed as { page: { events: { eventId: number }[] } }).page.events.map(({ eventId }) => eventId);
  };
  assert.deepEqual(await read({}), [20_002, 20_003, 20_004]);
  assert.deepEqual(await read({ sessionId: "paged-1" }), [20_003]);
  assert.deepEqual(await read({ events: ["SessionIdle"] }), []);
  assert.deepEqual((await call("listEvents", { ...filter, afterEventId: 20_000 })).listed, {
    kind: "CursorExpired",
    oldestEventId: 20_002,
  });
});

test("a crew and a work item add no row to a subscription, and the crew's list holds only its own work", async () => {
  points.length = 0;
  const now = Date.now();
  await store(`INSERT INTO crews (crew_id, tenant_id, name, foreman_persona_id, created_at, updated_at)
    SELECT value, 'tenant', value, 'persona', 1, 1 FROM json_each('["crew", "other-crew"]')`);
  const spineItem = "https://github.com/a/b/issues/1";
  const subscribe = async (createdAt: number, work: object): Promise<{ subscriptionId: string; written: number }> => {
    const { created } = await call("createSubscription", {
      subscription: {
        sessionId: "running-2",
        prompt: "prompt",
        goal: `goal ${createdAt - now}`,
        events: ["TurnCompleted"],
        crewTags: [],
        expiresAt: new Date(now + 3_600_000).toISOString(),
        ...work,
      },
      now: createdAt,
    });
    const { written } = await rowsOf("createSubscription");
    return { ...(created as { subscription: { subscriptionId: string } }).subscription, written };
  };
  const plain = await subscribe(now, {});
  const older = await subscribe(now + 1, { crewId: "crew", spineItem });
  const newer = await subscribe(now + 2, { crewId: "crew", spineItem });
  await subscribe(now + 3, { crewId: "other-crew", spineItem });
  assert.deepEqual([older.written, newer.written], [plain.written, plain.written]);
  assert.ok(plain.written > 0 && plain.written <= 7, `a subscription wrote ${plain.written} rows`);

  const { subscriptions } = await call("listSubscriptions", { filter: { crewId: "crew" } });
  assert.deepEqual(
    (subscriptions as Record<string, unknown>[]).map(({ subscriptionId, crewId, goal, spineItem }) => ({
      subscriptionId,
      crewId,
      goal,
      spineItem,
    })),
    [
      { subscriptionId: newer.subscriptionId, crewId: "crew", goal: "goal 2", spineItem },
      { subscriptionId: older.subscriptionId, crewId: "crew", goal: "goal 1", spineItem },
    ],
  );
});

test("a refused delete of a replaced snapshot still ends the turn, and gives the key to the queue", async () => {
  await storeSessions("refused", 3, "Running", "Running");
  await store("CREATE TABLE queued_deletions (storage_key TEXT NOT NULL)");
  await store(`
    CREATE TRIGGER queued_deletion AFTER INSERT ON snapshot_deletions
    BEGIN INSERT INTO queued_deletions VALUES (NEW.storage_key); END`);
  const replacedBefore = { "refused-1": false, "refused-2": true, "refused-3": false };
  for (const [sessionId, replaced] of Object.entries(replacedBefore)) {
    const snapshot = (snapshotSeq: number) => ({
      snapshotId: `${sessionId}-${snapshotSeq}`,
      boxId: `box-${sessionId}`,
      snapshotSeq,
      storageKey: `tenant/${sessionId}/work/${snapshotSeq}`,
      createdAt: 1,
    });
    const older = { ...snapshot(1), turnId: "turn", sizeBytes: 8, updatedAt: 1, replaced };
    for (const { storageKey } of [older, snapshot(2)]) await env.STORE.put(storageKey, "snapshot");
    await store(`
      UPDATE turn_records SET phase = 'Snapshotting',
        details = json_set(details, '$.snapshotRequests', json('${JSON.stringify([snapshot(2)])}'))
      WHERE session_id = '${sessionId}'`);
    await store(`
      UPDATE session_records SET details = json_set(details, '$.snapshots', json('${JSON.stringify([older])}'))
      WHERE session_id = '${sessionId}'`);
    await env.TENANT.getByName("tenant").refuseNextDelete();
    const message = { type: "SnapshotDone", snapshotId: `${sessionId}-2`, sizeBytes: 8, digest: "0".repeat(64) };
    await call("hostMessage", { hostId: "host", message });
  }

  assert.deepEqual(
    await store(`
      SELECT t.state AS turn, s.state AS session, json_extract(s.details, '$.snapshots[#-1].snapshotId') AS snapshot
      FROM turn_records t JOIN session_records s USING (session_id) WHERE session_id LIKE 'refused-%' ORDER BY session_id`),
    Object.keys(replacedBefore).map((sessionId) => ({
      turn: "Completed",
      session: "Idle",
      snapshot: `${sessionId}-2`,
    })),
  );
  assert.deepEqual(await store("SELECT storage_key FROM queued_deletions"), [
    { storage_key: "tenant/refused-1/work/1" },
    { storage_key: "tenant/refused-2/work/1" },
    { storage_key: "tenant/refused-3/work/1" },
  ]);
  assert.deepEqual(await store("SELECT * FROM snapshot_deletions WHERE storage_key LIKE 'tenant/refused-%'"), []);
});

test("a deletion the queue refuses stays stored, and the next call sends it", async () => {
  await storeSessions("unsent", 1, "Idle", "Completed");
  const storageKey = "tenant/unsent-1/work/1";
  const snapshot = { snapshotId: "unsent", boxId: "box-unsent-1", turnId: "turn-unsent-1", snapshotSeq: 1, storageKey };
  await store(`
    UPDATE session_records SET details = json_set(details, '$.snapshots',
      json('${JSON.stringify([{ ...snapshot, sizeBytes: 8, createdAt: 1, updatedAt: 1 }])}'))
    WHERE session_id = 'unsent-1'`);
  const tenant = env.TENANT.getByName("tenant");
  const queued = (): Promise<unknown[]> =>
    store(`SELECT * FROM snapshot_deletions WHERE storage_key = '${storageKey}'`);

  await tenant.refuseDeletions(true);
  const deleted = tenant.nextDeletion(storageKey);
  const { archived } = await call("archiveSession", { sessionId: "unsent-1", now: Date.now() });
  assert.equal((archived as { kind: string }).kind, "Archived");
  assert.equal((await queued()).length, 1);

  await tenant.refuseDeletions(false);
  await call("getSession", { sessionId: "unsent-1" });
  await deleted;
  assert.deepEqual(await queued(), []);
});

test("a page of a long session's turns or handovers reads about its own rows, and one turn's handovers read that turn", async () => {
  await storeSessions("long", 1, "Idle", "Completed");
  const handover = { hostId: "host", variableNames: ["TOKEN"], repositoryCredentialSource: "None" };
  await store(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400)
    INSERT INTO turn_records (${TURN_COLUMNS})
    SELECT 'long-' || i, 'long-1', 0, 'Completed', 'Ended', i, 0, 'host', 'box-long-1', 1, i, i, 'prompt',
      json_patch('${TURN_DETAILS}', json_object(
        'previousTurnId', iif(i > 1, 'long-' || (i - 1), NULL),
        'previousHandoverTurnId', iif(i > 100, 'long-' || ((i - 1) / 100 * 100), NULL),
        'handovers', iif(i % 100 = 0,
          json_array(json_patch('${JSON.stringify(handover)}', json_object('credentialHandoverId', 'handover-' || (1000 - i), 'createdAt', max(i, 300)))),
          json_array())))
    FROM n`);
  await store(`
    UPDATE turn_records SET created_at = 401, details = json_set(details, '$.previousTurnId', 'long-400',
      '$.previousHandoverTurnId', 'long-400') WHERE turn_id = 'turn-long-1'`);
  const page = async (
    operation: string,
    input: object,
  ): Promise<{ turnIds: string[]; after: unknown; read: number }> => {
    points.length = 0;
    const { turns, handovers, nextCursor } = await call(operation, { sessionId: "long-1", ...input });
    const { read } = await rowsOf(operation);
    const listed = (turns ?? handovers) as { turnId: string }[];
    return { turnIds: listed.map(({ turnId }) => turnId), after: nextCursor, read };
  };

  const newest = await page("listTurns", { limit: 3 });
  const next = await page("listTurns", { limit: 3, after: newest.after });
  const oldest = await page("listTurns", { limit: 2, order: "CreatedAscending" });
  const handed = await page("listCredentialHandovers", { limit: 3 });
  const last = await page("listCredentialHandovers", { limit: 3, after: handed.after });
  const newestHanded = await page("listCredentialHandovers", { limit: 1 });
  const ascending = { limit: 3, order: "CreatedAscending" };
  const oldestHanded = await page("listCredentialHandovers", ascending);
  const lastAscending = await page("listCredentialHandovers", { ...ascending, after: oldestHanded.after });
  const ofOne = await page("listCredentialHandovers", { turnId: "long-200" });
  assert.deepEqual(
    [newest, next, oldest, handed, last, newestHanded, oldestHanded, lastAscending, ofOne].map(
      ({ turnIds }) => turnIds,
    ),
    [
      ["turn-long-1", "long-400", "long-399"],
      ["long-398", "long-397", "long-396"],
      ["long-1", "long-2"],
      ["long-400", "long-100", "long-200"],
      ["long-300"],
      ["long-400"],
      ["long-300", "long-200", "long-100"],
      ["long-400"],
      ["long-200"],
    ],
  );
  assert.equal(handed.read - newestHanded.read, 2);
  const reads = [newest, next, handed, last, oldestHanded, lastAscending, ofOne].map(({ read }) => read);
  assert.ok(Math.max(...reads) <= 100, `pages of a session of 401 turns read ${reads.join(", ")} rows`);
});

test("a turn names the newest earlier turn that carries credentials or still can, past any that ended without", async (t) => {
  await drainHost(t);
  await storeSessions("handing", 1, "Running", "Running");
  const caller = { kind: "Turn", sessionId: "running-1", turnId: "turn-running-1" };
  const send = async (): Promise<string> => {
    const { sent } = await call("sendTurn", {
      sessionId: "handing-1",
      send: { prompt: "prompt" },
      hosts: [],
      now: Date.now(),
      caller: { principalId: "principal", ...caller },
    });
    const { turn } = sent as { turn: { turnId: string; sender: unknown } };
    assert.deepEqual(turn.sender, caller);
    return turn.turnId;
  };
  const cancelled = [await send(), await send()];
  for (const turnId of cancelled) await call("cancelTurn", { turnId, cancelledBy: "principal", now: Date.now() });
  const waiting = await send();
  assert.deepEqual(
    await store(`
      SELECT json_extract(details, '$.previousTurnId') AS previous, json_extract(details, '$.previousHandoverTurnId') AS handover
      FROM turn_records WHERE turn_id = '${waiting}'`),
    [{ previous: cancelled[1], handover: "turn-handing-1" }],
  );
});

test("the memory of a heartbeat writes one row for each turn that ran on its host, and the same report again writes none", async () => {
  await storeSessions("measured", 2, "Idle", "Completed");
  await storeSessions("unmeasured", 1, "Running", "Running");
  await storeSessions("unclaimed", 1, "Running", "Offered");
  const failure = { reason: "Cancelled", detail: "stopped", failedAt: "2026-01-01T00:00:00Z", createdAt: 1 };
  await store(`
    UPDATE turn_records SET state = 'Failed', details = json_set(details, '$.failure', json('${JSON.stringify({ ...failure, offered: true })}'))
    WHERE turn_id = 'turn-measured-2'`);
  await store(`UPDATE turn_records SET box_memory = '{"reservedMib":4096}'
    WHERE turn_id IN ('turn-running-1', 'turn-measured-1', 'turn-measured-2', 'turn-elsewhere-1', 'turn-unmeasured-1')`);
  const turnIds = ["running-1", "measured-1", "measured-2", "elsewhere-1", "unclaimed-1", "gone"];
  const turns = turnIds.map((id, at) => ({ turnId: `turn-${id}`, usedMib: 1000 + at }));
  const written: number[] = [];
  for (const _ of ["first", "again"]) {
    await call("recordTurnMemory", { hostId: "host", turns });
    written.push((await rowsOf("recordTurnMemory")).written);
  }
  assert.deepEqual(written, [3, 0]);

  const shown = [];
  for (const id of [...turnIds, "unmeasured-1"]) {
    const { turn } = (await call("getTurn", { turnId: `turn-${id}` })) as {
      turn: { state: string; boxMemory?: { reservedMib: number; usedMib?: number } } | null;
    };
    shown.push([id, turn?.state, turn?.boxMemory?.reservedMib, turn?.boxMemory?.usedMib]);
  }
  assert.deepEqual(shown, [
    ["running-1", "Running", 4096, 1000],
    ["measured-1", "Completed", 4096, 1001],
    ["measured-2", "Failed", 4096, 1002],
    ["elsewhere-1", "Running", 4096, undefined],
    ["unclaimed-1", "Offered", undefined, undefined],
    ["gone", undefined, undefined, undefined],
    ["unmeasured-1", "Running", 4096, undefined],
  ]);
  const { sessions } = await call("getBulkSessions", { sessionIds: ["measured-1"] });
  const [{ lastTurn }] = sessions as [{ lastTurn: { boxMemory: object } }];
  const listed = (await call("listTurns", { sessionId: "measured-1" })) as { turns: { boxMemory: object }[] };
  for (const { boxMemory } of [lastTurn, ...listed.turns])
    assert.deepEqual(boxMemory, { reservedMib: 4096, usedMib: 1001 });
});

test("the memory of 35,000 turns in a week groups to the max, p90 and count of the turns themselves, and reads each turn once", async () => {
  const DAY = 86_400_000;
  const TURNS = 35_000;
  const REPOSITORIES = 25;
  const from = Date.UTC(2026, 11, 14);
  const turns = Array.from({ length: TURNS }, (_, at) => ({
    at: from + Math.floor((at * 7 * DAY) / TURNS),
    persona: `persona-${at % 4}`,
    repository: `https://github.com/a/r${(at * 13) % REPOSITORIES}`,
    used: 1 + ((at * 7919) % 4093),
  }));
  const weekly = (await worker.getDurableObjectStorage("TENANT", { name: "weekly" })) as {
    exec(statement: string): Promise<unknown>;
  };
  await env.TENANT.getByName("weekly").handle({
    tenantApiVersion: TenantApiProtocol.Version,
    operation: "listPersonas",
    input: { tenantId: "weekly" },
  });
  await weekly.exec(`
    INSERT INTO session_records (session_id, is_open, state, entered_at, principal_id, persona_id, repository, harness, harness_version,
      model, host_id, box_id, box_memory_mib, box_disk_mib, last_turn_id, last_turn_state, last_turn_at, created_at, updated_at, details)
    VALUES ('session', 0, 'Archived', 1, 'principal', 'persona', 'https://github.com/a/b', 'ClaudeCode', '1',
      'model', 'host', 'box', 4096, 20480, 'turn', 'Completed', 1, 1, 1, '${DETAILS}')`);
  await weekly.exec(`
    INSERT INTO personas (persona_id, tenant_id, name, harness, created_at, updated_at)
    SELECT 'persona-' || value, 'weekly', 'Builder ' || value, 'ClaudeCode', 1, 1 FROM json_each('[0, 1, 2, 3]')`);
  for (let start = 0; start < TURNS; start += 1000) {
    const rows = turns
      .slice(start, start + 1000)
      .map(
        ({ at, persona, repository, used }, index) =>
          `(${at}, 'turn-${start + index}', 'session', '${persona}', '${repository}', ${used})`,
      );
    await weekly.exec(`INSERT INTO turn_memory VALUES ${rows.join(", ")}`);
  }

  const answer = await env.TENANT.getByName("weekly").handle({
    tenantApiVersion: TenantApiProtocol.Version,
    operation: "groupTurnMemory",
    input: {
      tenantId: "weekly",
      from,
      to: from + 7 * DAY,
      filter: [],
      bucketMs: DAY,
      groupBy: ["personaName", "repository"],
    },
  });
  const { groups } = (answer.result as { grouped: { groups: Record<string, string | number>[] } }).grouped;
  const expected = new Map<string, number[]>();
  for (const { at, persona, repository, used } of turns) {
    const key = `${Math.floor((at - from) / DAY)} ${persona.replace("persona-", "Builder ")} ${repository}`;
    expected.set(key, [...(expected.get(key) ?? []), used]);
  }
  assert.equal(expected.size, 7 * 4 * REPOSITORIES);
  assert.deepEqual(
    new Map(
      groups.map(({ bucketStart, personaName, repository, maxMib, p90Mib, count }) => [
        `${(Number(bucketStart) - from) / DAY} ${personaName} ${repository}`,
        { maxMib, p90Mib, count },
      ]),
    ),
    new Map(
      [...expected].map(([key, used]) => {
        const count = used.length;
        const p90Mib = used.toSorted((left, right) => left - right)[Math.ceil((count * 90) / 100) - 1];
        return [key, { maxMib: Math.max(...used), p90Mib, count }];
      }),
    ),
  );
  const { read } = await rowsOf("groupTurnMemory");
  assert.ok(read >= TURNS && read < TURNS * 1.01, `grouping ${TURNS} turns read ${read} rows`);
});
