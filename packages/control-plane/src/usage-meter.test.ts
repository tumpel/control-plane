import assert from "node:assert/strict";
import { test } from "node:test";
import type { UsageBudget } from "./limits.ts";
import { UsageMeter } from "./usage-meter.ts";

const MINUTE = 60_000;
const START = 1_800_000_000_000 - (1_800_000_000_000 % MINUTE);

const meterOf = (budget: UsageBudget, rows: { rowsRead: number; rowsWritten: number }[] = []): UsageMeter => {
  const meter = new UsageMeter([], rows);
  meter.rebudget("Configured", [budget], START);
  return meter;
};

const hourly = (measure: UsageBudget["measure"], soft: number, hard: number): UsageBudget => ({
  measure,
  window: "Hour",
  soft,
  hard,
});

test("the first count saves at once and later counts wait for the end of the minute", () => {
  const meter = meterOf(hourly("Requests", 80, 100));

  meter.count("Writes", START + 1_000);
  assert.deepEqual(
    meter.saveDue(START + 1_000)?.map(({ used }) => used),
    [1],
  );

  meter.count("Reads", START + 2_000);
  assert.equal(meter.saveDue(START + 2_000), null);

  meter.count("Writes", START + MINUTE);
  assert.deepEqual(
    meter.saveDue(START + MINUTE)?.map(({ used }) => used),
    [3],
  );
});

test("limits read again keep the counts the meter already holds", () => {
  const meter = meterOf(hourly("Requests", 80, 100));
  meter.count("Writes", START);
  meter.count("Writes", START);

  meter.rebudget("Free", [hourly("Requests", 4, 5)], START + 1_000);

  const usage = meter.usage(START + 1_000);
  assert.equal(usage.tier, "Free");
  assert.deepEqual(
    usage.counters.map(({ used, limit }) => ({ used, limit })),
    [{ used: 2, limit: 5 }],
  );
});

test("a spent budget of writes refuses every write, no read and no change of the limits", () => {
  const meter = meterOf(hourly("Writes", 1, 1));
  meter.count("Reads", START);
  assert.equal(meter.spent("All", START), null);
  meter.count("Writes", START);

  const refused = (["All", "Reading", "None"] as const).map((budgets) => meter.spent(budgets, START)?.measure);
  assert.deepEqual(refused, ["Writes", undefined, undefined]);
});

test("a budget warns at its own soft value, and a jump past both values leaves both signals", () => {
  const rows = [{ rowsRead: 0, rowsWritten: 50 }];
  const meter = meterOf(hourly("RowsWritten", 50, 90), rows);
  const signals = () => meter.count(null, START).map(({ event, soft, limit }) => ({ event, soft, limit }));
  assert.deepEqual(signals(), [{ event: "UsageNearLimit", soft: 50, limit: 90 }]);
  assert.deepEqual(signals(), []);

  const jumping = meterOf(hourly("RowsWritten", 50, 90), [{ rowsRead: 0, rowsWritten: 90 }]);
  assert.deepEqual(
    jumping.count(null, START).map(({ event }) => event),
    ["UsageNearLimit", "UsageLimitReached"],
  );
});
