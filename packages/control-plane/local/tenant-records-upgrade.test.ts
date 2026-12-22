import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestHarness } from "wrangler";
import type { Migration } from "../src/durable-migrate.ts";

type Row = Record<string, unknown>;

const COPY = "0165_tenant_records.sql";
const LEAVE = "0171_leave_old_tenant_tables.sql";
const directory = new URL("../migrations/tenant/", import.meta.url);
const local = (file: string): string => readFileSync(new URL(file, import.meta.url), "utf8");
const leaveRelease = readdirSync(directory)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => ({ name, sql: readFileSync(new URL(name, directory), "utf8") }));
const dropRelease = [...leaveRelease, { name: "drop.sql", sql: local("tenant-records-drop.sql") }];
const copyRelease = leaveRelease.filter(({ name }) => name < LEAVE);
const beforeCopy = leaveRelease.filter(({ name }) => name < COPY);
const NEWEST_ROWS = local("tenant-rows.sql");

const OLDER_ROWS = `
  INSERT INTO sessions (session_id, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model, state,
    last_line_seq, endpoint, created_at, updated_at, box_memory_mib) VALUES
    ('live', 'p1', 'h1', 'b1', 'agent', 'https://github.com/o/r', 'ClaudeCode', '1.0', 'opus', 'Idle', 3, 'https://api.example', 1, 9, 8192),
    ('gone', 'p1', 'h1', 'b2', 'agent', 'https://github.com/o/r', 'ClaudeCode', '1.0', 'opus', 'Archived', 1, 'https://api.example', 2, 8, 4096);
  INSERT INTO session_tags VALUES ('live', 'crew:a');
  INSERT INTO turns (turn_id, session_id, host_id, box_id, prompt, state, line_count, created_at, updated_at) VALUES
    ('t1', 'live', 'h1', 'b1', 'First', 'Completed', 3, 1, 5),
    ('t2', 'live', 'h1', 'b1', 'Second', 'Failed', 0, 6, 7),
    ('t3', 'gone', 'h1', 'b2', 'Only', 'Completed', 1, 2, 4);
  INSERT INTO turn_failures VALUES ('t2', 'live', 'HarnessExited', 'it exited', '2026-10-01T08:00:00.000Z', 7);
  INSERT INTO snapshots VALUES ('n1', 'live', 'b1', 't1', 1, 't/live/work/1', 8, 5, 5), ('n2', 'gone', 'b2', 't3', 1, 't/gone/work/1', 8, 4, 4);
  INSERT INTO events (event_id, payload, created_at) VALUES (7, '{"event":"SessionIdle","sessionId":"live"}', 7);
  INSERT INTO event_sessions (event_id, session_id) VALUES (7, 'live');
  INSERT INTO subscriptions (subscription_id, session_id, prompt, goal, expires_at, cursor_event_id, created_at, updated_at)
    VALUES ('s1', 'live', 'Watch', 'Done', '2027-01-01T00:00:00.000Z', 7, 6, 6);
  INSERT INTO subscription_events VALUES ('s1', 'TurnFailed');
  INSERT INTO subscription_crew_tags VALUES ('s1', 'crew:a');
  INSERT INTO subscription_actives VALUES ('s1');`;

const harness = createTestHarness({
  root: fileURLToPath(new URL("..", import.meta.url)),
  workers: [
    {
      config: {
        name: "migrated-object",
        main: "local/migrated-object.ts",
        compatibility_date: "2026-10-01",
        durable_objects: { bindings: [{ name: "OBJECT", class_name: "MigratedObject" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["MigratedObject"] }],
      },
    },
  ],
});
const worker = harness.getWorker();
let origin: string;

const migrationFailure = async (object: string, migrations: Migration[]): Promise<string> => {
  const answer = await fetch(origin, { method: "POST", body: JSON.stringify({ object, migrations }) });
  return answer.text();
};

const migrate = async (object: string, migrations: Migration[]): Promise<void> =>
  assert.equal(await migrationFailure(object, migrations), "");

const exec = async (object: string, statement: string): Promise<Row[]> =>
  (await worker.getDurableObjectStorage("OBJECT", { name: object })).exec(statement);

const schemaOf = async (object: string): Promise<Row[]> =>
  exec(
    object,
    "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '\\_cf%' ESCAPE '\\' ORDER BY type, name",
  );

const rowsOf = async (object: string): Promise<Map<string, string[]>> => {
  const tables = (await schemaOf(object)).filter(
    ({ type, name }) => type === "table" && !String(name).startsWith("__"),
  );
  const rows = new Map<string, string[]>();
  for (const { name } of tables) {
    const held = await exec(object, `SELECT * FROM "${name}"`);
    rows.set(String(name), held.map((row) => JSON.stringify(Object.values(row))).sort());
  }
  return rows;
};

before(async () => {
  origin = (await harness.listen()).url.href;
});

after(() => harness.close());

test("an upgrade that skips releases ends with the schema and rows of one that skips none", async () => {
  await migrate("empty", dropRelease);
  const schema = await schemaOf("empty");

  const starts = {
    "0101": OLDER_ROWS,
    "0125": OLDER_ROWS,
    "0144": OLDER_ROWS,
    "0151": OLDER_ROWS,
    [COPY]: NEWEST_ROWS,
  };
  for (const [start, rows] of Object.entries(starts)) {
    const upgrade = async (object: string, ...releases: Migration[][]): Promise<string> => {
      await migrate(
        object,
        dropRelease.filter(({ name }) => name < start),
      );
      await exec(object, rows);
      for (const release of releases) await migrate(object, release);
      return object;
    };
    const [together, apart] = await Promise.all([
      upgrade(`together ${start}`, dropRelease),
      upgrade(`apart ${start}`, copyRelease, leaveRelease, dropRelease),
    ]);

    assert.deepEqual(await schemaOf(together), schema, start);
    assert.deepEqual(await schemaOf(apart), schema, start);
    assert.deepEqual(await exec(together, "PRAGMA foreign_key_check"), []);
    assert.deepEqual(await rowsOf(together), await rowsOf(apart), start);
    if (rows !== OLDER_ROWS) continue;
    assert.deepEqual(
      await exec(
        together,
        `SELECT session_id, box_memory_mib, last_turn_state, json_extract(details, '$.newestTurnId') AS newest
         FROM session_records ORDER BY session_id`,
      ),
      [
        { session_id: "gone", box_memory_mib: 4096, last_turn_state: "Completed", newest: "t3" },
        { session_id: "live", box_memory_mib: 8192, last_turn_state: "Failed", newest: "t2" },
      ],
    );
  }
});

test("a copy that fails half way leaves the old rows and no new table, and the next open finishes it", async () => {
  await migrate("fails", beforeCopy);
  await exec("fails", NEWEST_ROWS);
  const dues = await exec("fails", "DELETE FROM trigger_schedule_dues RETURNING trigger_id, due_at");
  const [schema, rows] = [await schemaOf("fails"), await rowsOf("fails")];

  assert.match(await migrationFailure("fails", copyRelease), /NOT NULL constraint failed: wake_schedules.due_at/);
  assert.deepEqual(await schemaOf("fails"), schema);
  assert.deepEqual(await rowsOf("fails"), rows);
  assert.deepEqual(await exec("fails", `SELECT name FROM __migrations WHERE name = '${COPY}'`), []);

  for (const { trigger_id, due_at } of dues)
    await exec("fails", `INSERT INTO trigger_schedule_dues (trigger_id, due_at) VALUES ('${trigger_id}', '${due_at}')`);
  await migrate("fails", copyRelease);
  const [copied] = await exec("fails", "SELECT count(*) AS sessions FROM session_records");
  assert.equal(copied?.sessions, rows.get("sessions")?.length);
});
