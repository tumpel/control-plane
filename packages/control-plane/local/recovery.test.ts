import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { R2Bucket } from "@cloudflare/workers-types/index.ts";
import { createTestHarness } from "wrangler";
import type { Migration } from "../src/durable-migrate.ts";
import { type Boot, readRuns, type StartOutcome } from "../src/recovery.ts";

type Recovered = {
  migrate(migrations: Migration[]): Promise<void>;
  start(at: string): Promise<StartOutcome>;
  boot(): Promise<Boot>;
};
type Env = { OBJECT: { getByName(name: string): Recovered }; STORE: R2Bucket };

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

const harness = createTestHarness({
  root: fileURLToPath(new URL("..", import.meta.url)),
  workers: [
    {
      config: {
        name: "recovery",
        main: "local/migrated-object.ts",
        compatibility_date: "2026-10-01",
        durable_objects: { bindings: [{ name: "OBJECT", class_name: "RecoveredObject" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["RecoveredObject"] }],
        r2_buckets: [{ binding: "STORE", bucket_name: "store" }],
      },
    },
  ],
});
const worker = harness.getWorker();
let env: Env;

const exec = async (name: string, statement: string): Promise<Record<string, unknown>[]> =>
  (await worker.getDurableObjectStorage("OBJECT", { name })).exec(statement);

const filled = async (name: string, release: Migration[]): Promise<Recovered> => {
  const object = env.OBJECT.getByName(name);
  await object.migrate(beforeCopy);
  await exec(name, ROWS);
  await object.migrate(release);
  return object;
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
    const at = new Date().toISOString();
    const past = `${point} at ${at}`;
    await filled(past, release);
    const present = await filled(point, migrations);
    await exec(point, "DELETE FROM turn_records; DELETE FROM event_pages");

    assert.equal((await present.start(at)).ok, true);
    assert.equal((await env.OBJECT.getByName(past).boot()).kind, "RestartIntoSaved");
    assert.equal((await present.boot()).kind, "Finished");

    const run = (await readRuns(env.STORE, "tenant")).find(({ started }) => started.savedBookmark === point);
    assert.ok(run?.phase === "Finished" && run.exported !== null);
    assert.equal(run.finished.identical, true);
    const tables = await exec(
      past,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite%'",
    );
    const { rows: counts, parts } = run.exported;
    assert.deepEqual(Object.keys(counts).sort(), tables.map(({ name }) => String(name)).sort());
    for (const table of Object.keys(counts)) {
      const keys = parts.filter((key) => key.includes(`/${table}-`));
      const texts = await Promise.all(keys.map(async (key) => (await env.STORE.get(key))?.text()));
      const exported = texts.join("").split("\n").slice(0, -1);
      const rows = (await exec(past, `SELECT * FROM "${table}"`)).map((row) => JSON.stringify(row));
      assert.deepEqual(exported.sort(), rows.sort(), table);
    }
  });
