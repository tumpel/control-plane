import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { migratedDatabase } from "./scenarios/harness/runtime.ts";

const MIGRATIONS = new URL("../migrations/tenant/", import.meta.url);
const PRESENT = readFileSync(new URL("0108_host_reports_present.sql", MIGRATIONS), "utf8");

test("the presence migration marks a host heard within the 90-second grace present and an older one absent", () => {
  const db = migratedDatabase(MIGRATIONS, "0108_host_reports_present.sql");
  const now = Date.now();
  for (const [hostId, heardAt] of [
    ["heard", now - 80_000],
    ["silent", now - 100_000],
  ] as const) {
    db.prepare(
      `INSERT INTO host_reports (host_id, box_capacity, channel_protocol, memory_budget_mib, memory_held_mib,
        memory_available_mib, disk_budget_mib, disk_held_mib, load_average, heard_at, created_at)
      VALUES (?, 4, 44, 30000, 0, 30000, 1000000, 0, 0, ?, ?)`,
    ).run(hostId, heardAt, heardAt);
  }

  db.exec(PRESENT);

  assert.deepEqual(
    db
      .prepare("SELECT host_id, present FROM host_reports ORDER BY host_id")
      .all()
      .map((row) => ({ ...row })),
    [
      { host_id: "heard", present: 1 },
      { host_id: "silent", present: 0 },
    ],
  );
});
