import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const sqlOf = (file: string): string => readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8");

const migrated = (changedByOperator: object) => {
  const db = new DatabaseSync(":memory:");
  db.exec(sqlOf("0036_stored_limits.sql"));
  db.exec(sqlOf("0037_wake_trigger_limits.sql"));
  db.exec(sqlOf("0038_wake_trigger_soft_values.sql"));
  db.prepare("UPDATE deployment_limits SET limits = json_patch(limits, ?)").run(JSON.stringify(changedByOperator));
  const stored = () => JSON.parse(String(db.prepare("SELECT limits FROM deployment_limits").get()?.limits));
  const before = stored();
  db.exec(sqlOf("0039_wake_trigger_limits_step.sql"));
  return { before, after: stored() };
};

test("the migration raises the wake-up trigger limits of both presets and the ceiling by one step and changes nothing else", () => {
  const { before, after } = migrated({});
  const preset = { wakeTriggersPerSession: { soft: 18, hard: 30 }, wakeTriggersPerTenant: { soft: 70, hard: 120 } };
  assert.deepEqual(after, {
    ...before,
    free: { ...before.free, ...preset },
    configured: { ...before.configured, ...preset },
    ceiling: {
      ...before.ceiling,
      wakeTriggersPerSession: { soft: 50, hard: 84 },
      wakeTriggersPerTenant: { soft: 200, hard: 340 },
    },
  });
});

test("the migration leaves a wake-up trigger limit of which an operator changed one value", () => {
  const { before, after } = migrated({
    free: { wakeTriggersPerSession: { soft: 15 }, wakeTriggersPerTenant: { hard: 110 } },
    configured: { wakeTriggersPerSession: { hard: 25 }, wakeTriggersPerTenant: { soft: 65 } },
    ceiling: { wakeTriggersPerSession: { soft: 40 }, wakeTriggersPerTenant: { hard: 300 } },
  });
  assert.deepEqual(after, before);
});
