import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const LEAVE = "0171_leave_old_tenant_tables.sql";
const DROP = "0173_drop_old_tenant_tables.sql";
const migrations = new URL("../migrations/tenant/", import.meta.url);
const sqlOf = (file: string): string => readFileSync(new URL(file, migrations), "utf8");

const databaseBefore = (migration: string): DatabaseSync => {
  const db = new DatabaseSync(":memory:");
  const files = readdirSync(migrations).filter((name) => name.endsWith(".sql") && name < migration);
  for (const file of files.sort()) {
    if (file.startsWith("0165_")) db.exec(readFileSync(new URL("./tenant-rows.sql", import.meta.url), "utf8"));
    db.exec(sqlOf(file));
  }
  return db;
};

const read = (db: DatabaseSync, query: string): unknown[] =>
  db
    .prepare(query)
    .all()
    .map((row) => Object.values(row).join(" "));

test("the migration queues the snapshots and packs only the old table names, none that a session or a prebuild uses, and all at a time an alarm takes", () => {
  const db = databaseBefore(LEAVE);
  db.exec(`
    INSERT INTO snapshot_deletions VALUES ('t/build/work/9', 0, 0);
    INSERT INTO snapshots VALUES
      ('n4', 'running', 'b1', 'r1', 4, 't/running/snapshots/4', 1, 1, 1),
      ('n5', 'build', 'b7', 'b1', 5, 't/build/layer/1', 1, 1, 1);
    UPDATE session_records SET details = json_set(details, '$.snapshots', json('[]')) WHERE session_id = 'running'`);
  db.exec(sqlOf(LEAVE));
  assert.deepEqual(read(db, "SELECT * FROM snapshot_deletions ORDER BY storage_key"), [
    "t/build/work/9 0 1",
    "t/packs/ 0 1",
    "t/running/snapshots/4 0 1",
    "t/running/work/1 0 1",
  ]);
});

test("the migration keeps the triggers that start sessions, and a firing lives as long as its trigger or schedule", () => {
  const db = databaseBefore(LEAVE);
  const side = ["trigger_github_events", "cancelled_start_deliveries"];
  const starting = (): unknown[] =>
    ["triggers", ...side].map((table) => read(db, `SELECT * FROM ${table} WHERE trigger_id = 'tenant'`));
  const before = starting();
  const firings = (): unknown[] => read(db, "SELECT trigger_id, delivery_id FROM trigger_firings ORDER BY 1, 2");
  db.exec("INSERT INTO trigger_firings VALUES ('deleted before', 'one')");
  db.exec(sqlOf(LEAVE));

  assert.deepEqual(starting(), before);
  assert.deepEqual(read(db, "SELECT trigger_id FROM triggers"), ["tenant"]);
  const ofCron = ["cron 2026-12-22T08:00:00.000Z", "cron 2026-12-22T09:00:00.000Z"];
  assert.deepEqual(firings(), [...ofCron, "tenant delivery-8"]);
  db.exec("DELETE FROM triggers WHERE trigger_id = 'tenant'");
  assert.deepEqual(firings(), ofCron);
  db.exec("DELETE FROM session_records WHERE session_id = 'suspended'");
  assert.deepEqual(firings(), []);
});

test("the drop queues again what only the old table names, with the packs, and changes no other row that stays", () => {
  const db = databaseBefore(DROP);
  db.exec(`
    INSERT INTO snapshots VALUES
      ('n4', 'running', 'b1', 'r1', 4, 't/running/snapshots/4', 1, 1, 1),
      ('n5', 'build', 'b7', 'b1', 5, 't/build/layer/1', 1, 1, 1);
    DELETE FROM snapshot_deletions`);
  const rows = (): Map<unknown, unknown[]> =>
    new Map(
      read(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((name) => [
        name,
        read(db, `SELECT * FROM ${name} ORDER BY 1`),
      ]),
    );
  const before = rows();
  db.exec(sqlOf(DROP));

  const { snapshot_deletions: queued, ...kept } = Object.fromEntries(rows());
  assert.deepEqual(queued, ["t/packs/ 0 1", "t/running/snapshots/4 0 1"]);
  for (const [table, held] of Object.entries(kept)) assert.deepEqual(held, before.get(table), table);
});
