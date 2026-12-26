import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { limitsInForce } from "../src/limits.ts";

const sqlOf = (file: string): string => readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8");

const pair = (perMinute: number, burst: number, hardPerMinute: number, hardBurst: number) => ({
  soft: { perMinute, burst },
  hard: { perMinute: hardPerMinute, burst: hardBurst },
});

const rows = (measure: "RowsWritten" | "RowsRead", soft: number, hard: number) => ({
  measure,
  window: "Hour" as const,
  soft,
  hard,
});

const migrated = (changedByOperator: object) => {
  const db = new DatabaseSync(":memory:");
  db.exec(sqlOf("0036_stored_limits.sql"));
  db.exec(sqlOf("0037_wake_trigger_limits.sql"));
  db.exec(sqlOf("0038_wake_trigger_soft_values.sql"));
  db.exec(sqlOf("0039_wake_trigger_limits_step.sql"));
  db.prepare("UPDATE deployment_limits SET limits = json_patch(limits, ?)").run(JSON.stringify(changedByOperator));
  const stored = () => JSON.parse(String(db.prepare("SELECT limits FROM deployment_limits").get()?.limits));
  const before = stored();
  db.exec(sqlOf("0040_final_limits.sql"));
  return { before, after: stored() };
};

test("the migration stores the final rates and row budgets and keeps the Free budgets and the wake-up trigger limits", () => {
  const { before, after } = migrated({});
  const preset = {
    writes: pair(20, 50, 40, 90),
    reads: pair(70, 270, 120, 450),
    webhookDeliveries: pair(160, 340, 270, 570),
    hostFrames: pair(220, 300, 370, 500),
  };
  assert.deepEqual(after, {
    ...before,
    free: { ...before.free, ...preset },
    configured: {
      ...before.configured,
      ...preset,
      usage: [rows("RowsWritten", 50_000, 90_000), rows("RowsRead", 60_000_000, 100_000_000)],
    },
    ceiling: {
      ...before.ceiling,
      writes: pair(70, 150, 120, 250),
      reads: pair(200, 750, 340, 1250),
      webhookDeliveries: pair(450, 950, 750, 1590),
      hostFrames: pair(620, 840, 1040, 1400),
      usage: [rows("RowsWritten", 150_000, 250_000), rows("RowsRead", 170_000_000, 290_000_000)],
    },
  });
});

test("the migration leaves a limit of which an operator changed one value", () => {
  const rates = {
    writes: { hard: { burst: 199 } },
    reads: { hard: { perMinute: 599 } },
    webhookDeliveries: { soft: { burst: 339 } },
    hostFrames: { soft: { perMinute: 219 } },
  };
  const { before, after } = migrated({
    free: rates,
    configured: {
      ...rates,
      usage: [rows("RowsWritten", 50_000, 3_000_000), rows("RowsRead", 50_000_000, 100_000_000)],
    },
    ceiling: { ...rates, usage: [rows("RowsWritten", 2_000_000, 3_300_000), rows("RowsRead", 80_000_000, 90_000_000)] },
  });
  assert.deepEqual(after, before);
});

test("a tenant with limits of its own at the first ceiling gets the final ceiling, with no soft value above its hard one", () => {
  const { before, after } = migrated({});
  const { writes, reads, webhookDeliveries, hostFrames, usage } = before.ceiling;
  const own = {
    writes: { ...writes, hard: { perMinute: 120, burst: 120 } },
    reads: { ...reads, hard: { perMinute: 360, burst: 360 } },
    webhookDeliveries,
    hostFrames,
    usage,
  };
  const { limits } = limitsInForce({ deployment: after, tier: "Configured", own });
  assert.deepEqual(
    [limits.writes, limits.reads, limits.webhookDeliveries, limits.hostFrames, limits.usage],
    [
      pair(70, 120, 120, 120),
      pair(200, 360, 340, 360),
      pair(360, 360, 600, 1200),
      pair(360, 360, 600, 1200),
      [rows("RowsWritten", 150_000, 250_000), rows("RowsRead", 80_000_000, 100_000_000)],
    ],
  );
});
