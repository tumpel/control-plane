import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { R2Bucket } from "@cloudflare/workers-types/index.ts";
import { createTestHarness, unstable_readConfig } from "wrangler";
import type { Migration } from "../src/durable-migrate.ts";
import type { RunPhase, StartedRun, StartOutcome } from "../src/recovery.ts";

type Recovered = {
  become(oldest: Migration[], rows: string, newest: Migration[]): Promise<void>;
  restart(): Promise<void>;
  finishExport(): Promise<never>;
  recoveryStart(at: string, fault: "None"): Promise<StartOutcome>;
  recoveryStatus(): Promise<{ held: boolean; runs: RunPhase[] }>;
  recoveryRead(runId: string, part: string): Promise<string>;
};
type Env = { TENANT: { getByName(name: string): Recovered }; STORE: R2Bucket };

const TENANT_ID = "13648761-0cbe-413a-9edf-989c480ef4dd";
const directory = new URL("../migrations/tenant/", import.meta.url);
const migrations = readdirSync(directory)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => ({ name: name.replace(".sql", ""), sql: readFileSync(new URL(name, directory), "utf8") }));
const beforeCopy = migrations.filter(({ name }) => name < "0165");
const atCopy = migrations.filter(({ name }) => name < "0166");
const ROWS = `${readFileSync(new URL("tenant-rows.sql", import.meta.url), "utf8")}
  WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250)
  INSERT INTO session_tags (session_id, tag) SELECT session_id, 'tag-' || i FROM n, sessions WHERE session_id IN ('idle', 'failed');
  UPDATE turns SET prompt = printf('%.*c', 1500000, 'x') WHERE session_id = 'running';`;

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
        durable_objects: { bindings: [{ name: "TENANT", class_name: "RecoveredTenant" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["RecoveredTenant"] }],
        vars: {
          ...config.vars,
          TENANT_ID,
          TUMPEL_RECOVERY: { tenants: [TENANT_ID], rehearsalTenants: [] },
          SECRETS_KEK: randomBytes(32).toString("base64"),
        },
      },
    },
  ],
});
const worker = harness.getWorker();
let env: Env;

const exec = async (name: string, statement: string): Promise<Record<string, unknown>[]> =>
  (await worker.getDurableObjectStorage("TENANT", { name })).exec(statement);

const restart = (name: string): Promise<void> => assert.rejects(env.TENANT.getByName(name).restart());

const rowsOf = async (name: string): Promise<Map<string, string[]>> => {
  const tables = await exec(
    name,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite%' ORDER BY name",
  );
  const rows = new Map<string, string[]>();
  for (const { name: table } of tables)
    rows.set(String(table), (await exec(name, `SELECT * FROM "${table}"`)).map((row) => JSON.stringify(row)).sort());
  return rows;
};

const nextSession = async (): Promise<string> => String(await (await env.STORE.get("next-session"))?.text());

const heldAtStart = async (
  present: string,
  release: Migration[],
): Promise<{ rows: Map<string, string[]>; started: StartedRun }> => {
  await env.TENANT.getByName(present).become(beforeCopy, ROWS, migrations);
  await exec(present, "DELETE FROM turn_records; DELETE FROM event_pages");
  await restart(present);
  const [key] = await exec(present, "SELECT wrapped FROM data_keys");

  const at = new Date().toISOString();
  const past = `${present} at ${at}`;
  await env.TENANT.getByName(past).become(beforeCopy, ROWS, release);
  await exec(past, `INSERT INTO data_keys (data_key_id, wrapped, created_at) VALUES (1, '${key?.wrapped}', 1)`);
  const rows = await rowsOf(past);
  await restart(past);

  assert.equal((await env.TENANT.getByName(present).recoveryStart(at, "None")).ok, true);
  assert.equal(await nextSession(), past);
  const { held, runs } = await env.TENANT.getByName(past).recoveryStatus();
  const run = runs.at(-1);
  assert.ok(held && run?.phase === "Started");
  assert.equal(await nextSession(), present);
  return { rows, started: run.started };
};

before(async () => {
  await harness.listen();
  env = await harness.getWorker<Env>().getEnv();
});

after(() => harness.close());

for (const [point, release] of Object.entries({
  "before the copy": beforeCopy,
  "right after the copy": atCopy,
  "on the newest tables": migrations,
}))
  test(`a run to a point ${point} exports every row of every table as it was, and brings the tenant back unchanged`, async () => {
    const { rows, started } = await heldAtStart(point, release);
    await assert.rejects(env.TENANT.getByName(started.restoreBookmark).finishExport());

    const present = env.TENANT.getByName(await nextSession());
    const run = (await present.recoveryStatus()).runs.at(-1);
    assert.ok(run?.phase === "Finished");
    assert.equal(run.finished.identical, true);
    const exported = new Map<string, string[]>();
    for (const table of Object.keys(run.exported.rows)) {
      const parts = run.exported.parts.filter((key) => key.includes(`/${table}-`));
      const texts = await Promise.all(parts.map((part) => present.recoveryRead(started.runId, part)));
      exported.set(table, texts.join("").split("\n").slice(0, -1).sort());
    }
    assert.deepEqual(exported, rows);
  });

test("a run cut off during its export brings the tenant back, says it is incomplete and gives out no part", async () => {
  const { started } = await heldAtStart("cut off", migrations);
  await restart(started.restoreBookmark);

  const present = env.TENANT.getByName(await nextSession());
  const { held, runs } = await present.recoveryStatus();
  assert.deepEqual([held, runs.at(-1)?.phase], [false, "Incomplete"]);
  const part = `recovery/${TENANT_ID}/${started.at.slice(0, 10)}/${started.runId}/turn_records-0001.jsonl.sealed`;
  await assert.rejects(present.recoveryRead(started.runId, part));
});
