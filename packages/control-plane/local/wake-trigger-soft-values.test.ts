import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const sqlOf = (file: string): string => readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8");

test("the migration lowers the first soft values of the wake-up trigger limits and leaves a limit that an operator set", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(sqlOf("0036_stored_limits.sql"));
  db.exec(sqlOf("0037_wake_trigger_limits.sql"));
  db.exec(`UPDATE deployment_limits SET limits = json_patch(limits, '{
    "free": { "wakeTriggersPerSession": { "soft": 20, "hard": 30 }, "wakeTriggersPerTenant": { "soft": 80, "hard": 100 } }
  }')`);
  const stored = () => JSON.parse(String(db.prepare("SELECT limits FROM deployment_limits").get()?.limits));
  const before = stored();
  db.exec(sqlOf("0038_wake_trigger_soft_values.sql"));

  assert.deepEqual(stored(), {
    ...before,
    configured: {
      ...before.configured,
      wakeTriggersPerSession: { soft: 12, hard: 20 },
      wakeTriggersPerTenant: { soft: 60, hard: 100 },
    },
    ceiling: {
      ...before.ceiling,
      wakeTriggersPerSession: { soft: 34, hard: 57 },
      wakeTriggersPerTenant: { soft: 170, hard: 290 },
    },
  });
});
