import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { migratedDatabase } from "./scenarios/harness/runtime.ts";

const MIGRATIONS = new URL("../migrations/tenant/", import.meta.url);

test("the setup box size keeps stored setups at the 4096 MiB legacy reservation and refuses a size that is not positive", () => {
  const db = migratedDatabase(MIGRATIONS, "0109");
  db.exec(`INSERT INTO claude_setups (claude_setup_id, principal_id, secret_set_id, host_id, box_id, harness_version, endpoint, state, phase_due_at, created_at, updated_at)
    VALUES ('cst_stored', 'prn', 'sst', 'hst', 'box', '2.1.4', '', 'Starting', 2000, 1000, 1000)`);

  db.exec(readFileSync(new URL("0109_claude_setup_box_size.sql", MIGRATIONS), "utf8"));

  assert.deepEqual(
    {
      ...db
        .prepare("SELECT box_memory_mib, box_disk_mib FROM claude_setups WHERE claude_setup_id = 'cst_stored'")
        .get(),
    },
    { box_memory_mib: 4096, box_disk_mib: 32_768 },
  );
  assert.throws(
    () => db.exec("UPDATE claude_setups SET box_memory_mib = 0 WHERE claude_setup_id = 'cst_stored'"),
    /CHECK constraint failed/,
  );
});
