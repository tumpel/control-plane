import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { migratedDatabase } from "./scenarios/harness/runtime.ts";

const MIGRATIONS = new URL("../migrations/", import.meta.url);

test("memory oversubscription gives existing hosts 25 percent and holds new values to integers from 0 to 100", () => {
  const db = migratedDatabase(MIGRATIONS, "0030");
  db.exec(
    "INSERT INTO tenants (tenant_id, name, tier, created_at, updated_at) VALUES ('tnt', 'acme', 'Configured', 1000, 1000)",
  );
  db.exec(`INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at)
    VALUES ('hst_stored', 'tnt', 'stored', 'Online', 'Amd64', 2, 4294967296, 'key', '1.0.0', 1000, 1000)`);

  db.exec(readFileSync(new URL("0030_host_memory_oversubscription.sql", MIGRATIONS), "utf8"));

  assert.deepEqual(
    { ...db.prepare("SELECT memory_oversubscription_percent FROM hosts WHERE host_id = 'hst_stored'").get() },
    { memory_oversubscription_percent: 25 },
  );
  const percent = db.prepare("UPDATE hosts SET memory_oversubscription_percent = ? WHERE host_id = 'hst_stored'");
  percent.run(0);
  percent.run(100);
  for (const refused of [-1, 101, 25.5]) {
    assert.throws(
      () => percent.run(refused),
      /CHECK constraint failed: typeof\(memory_oversubscription_percent\) = 'integer' AND memory_oversubscription_percent BETWEEN 0 AND 100/,
    );
  }
  assert.throws(() => percent.run(null), /NOT NULL constraint failed: hosts.memory_oversubscription_percent/);
});
