import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const MIGRATIONS = new URL("../migrations/", import.meta.url);
const migration = (name: string): string => readFileSync(new URL(name, MIGRATIONS), "utf8");

test("memory oversubscription gives existing hosts 25 percent and holds new values between 0 and 100", () => {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  for (const name of readdirSync(MIGRATIONS)
    .filter((file) => file.endsWith(".sql"))
    .sort()) {
    if (name >= "0030") break;
    db.exec(migration(name));
  }
  const host = db.prepare(
    `INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at)
    VALUES (?, 'tnt', ?, 'Online', 'Amd64', 2, 4294967296, 'key', '1.0.0', 1000, 1000)`,
  );
  host.run("hst_stored", "stored");

  db.exec(migration("0030_host_memory_oversubscription.sql"));

  assert.deepEqual(
    { ...db.prepare("SELECT memory_oversubscription_percent FROM hosts WHERE host_id = 'hst_stored'").get() },
    { memory_oversubscription_percent: 25 },
  );
  const percent = db.prepare("UPDATE hosts SET memory_oversubscription_percent = ? WHERE host_id = 'hst_stored'");
  percent.run(0);
  percent.run(100);
  for (const outside of [-1, 101]) {
    assert.throws(
      () => percent.run(outside),
      /CHECK constraint failed: memory_oversubscription_percent BETWEEN 0 AND 100/,
    );
  }
  assert.throws(() => percent.run(null), /NOT NULL constraint failed: hosts.memory_oversubscription_percent/);
});
