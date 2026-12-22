import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { TenantApiProtocol } from "@tumpel/schemas";
import { createTestHarness } from "wrangler";
import { CURRENT_RELEASE_KEY } from "../src/releases.ts";
import { localRelease } from "./release.ts";

type TenantAnswer = { result: Record<string, unknown> };
type TenantStub = { handle(request: object): Promise<TenantAnswer> };
type LocalEnv = {
  DB: { prepare(query: string): { run(): Promise<unknown> } };
  RELEASES: { put(key: string, value: Uint8Array): Promise<unknown> };
  TENANT: { getByName(name: string): TenantStub };
};
type Usage = { counters: { measure: string; used: number }[] };

const ARCHIVED = 5000;
const HELD = 14;
const ELSEWHERE = 26;
const SESSION_COLUMNS =
  "session_id, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model, state, last_line_seq, endpoint, created_at, updated_at";
const TURN_COLUMNS =
  "turn_id, session_id, box_id, prompt, state, line_count, created_at, updated_at, host_id, offer_sent";

const harness = createTestHarness({
  root: fileURLToPath(new URL("..", import.meta.url)),
  workers: [{ configPath: "wrangler.jsonc", secrets: { SECRETS_KEK: randomBytes(32).toString("base64") } }],
});
const worker = harness.getWorker();
let env: LocalEnv;

const call = async (operation: string, input: object): Promise<Record<string, unknown>> => {
  const request = { tenantApiVersion: TenantApiProtocol.Version, operation, input: { tenantId: "tenant", ...input } };
  const answer = await env.TENANT.getByName("tenant").handle(request);
  assert.ok("result" in answer, JSON.stringify(answer));
  return answer.result;
};

const store = async (statement: string): Promise<void> => {
  await (await worker.getDurableObjectStorage("TENANT", { name: "tenant" })).exec(statement);
};

const rowsRead = async (): Promise<number> => {
  await call("readUsage", {});
  const { counters } = (await call("readUsage", {})).usage as Usage;
  const counter = counters.find(({ measure }) => measure === "RowsRead");
  assert.ok(counter);
  return counter.used;
};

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

const sessionsNamed = (prefix: string, count: number, state: string, hostId = "host"): string => `
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
  INSERT INTO sessions (${SESSION_COLUMNS})
  SELECT '${prefix}-' || i, 'principal', '${hostId}', 'box-${prefix}-' || i, 'persona', 'https://github.com/a/b', 'ClaudeCode', '1',
    'model', '${state}', 0, 'http://api.localhost', i, i FROM n`;

const turnsOf = (prefix: string, state: string, offerSent: number): string => `
  INSERT INTO turns (${TURN_COLUMNS})
  SELECT 'turn-' || session_id, session_id, box_id, 'prompt', '${state}', 0, created_at, updated_at, host_id, ${offerSent}
  FROM sessions WHERE session_id LIKE '${prefix}-%'`;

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
  await store(sessionsNamed("archived", ARCHIVED, "Archived"));
  await store(turnsOf("archived", "Completed", 1));
  await store(
    "INSERT INTO session_tags (session_id, tag) SELECT session_id, 'crew-' || (created_at / 8) FROM sessions",
  );
  await store(sessionsNamed("running", HELD, "Running"));
  await store(turnsOf("running", "Running", 1));
  await store(sessionsNamed("elsewhere", ELSEWHERE, "Running", "other-host"));
  await store(turnsOf("elsewhere", "Running", 1));
});

after(() => harness.close());

test("a heartbeat reads the open sessions and the waiting turns, not the archived sessions", async () => {
  await heartbeat();
  const start = await rowsRead();
  await heartbeat();
  const idle = (await rowsRead()) - start;
  assert.ok(idle <= 200, `a heartbeat with nothing waiting read ${idle} rows`);

  await store(sessionsNamed("waiting", 4, "Stopped"));
  await store(turnsOf("waiting", "Offered", 0));
  const queued = await rowsRead();
  await heartbeat();
  const waiting = (await rowsRead()) - queued;
  assert.ok(waiting <= 1500, `a heartbeat with four turns waiting read ${waiting} rows`);
});

test("a list by tag reads that tag's sessions and pages them newest first", async () => {
  const start = await rowsRead();
  const first = await call("listSessions", { filter: { tags: ["crew-100"], limit: 5 } });
  const read = (await rowsRead()) - start;
  const second = await call("listSessions", { filter: { tags: ["crew-100"], limit: 5, after: first.nextCursor } });

  const ids = [first, second].map(({ sessions }) =>
    (sessions as { sessionId: string }[]).map(({ sessionId }) => sessionId),
  );
  assert.deepEqual(ids, [
    ["archived-807", "archived-806", "archived-805", "archived-804", "archived-803"],
    ["archived-802", "archived-801", "archived-800"],
  ]);
  assert.deepEqual([first.total, second.total, second.nextCursor], [8, 8, null]);
  assert.ok(read <= 200, `a list by tag read ${read} rows`);
});
