import assert from "node:assert/strict";
import { test } from "node:test";
import { UsageMeter } from "./usage-meter.ts";

const MINUTE = 60_000;
const START = 1_800_000_000_000 - (1_800_000_000_000 % MINUTE);

const meterAt = (now: number): UsageMeter =>
  new UsageMeter("Configured", [{ measure: "Requests", window: "Hour", limit: 100 }], [], [], now);

test("the first count saves at once and later counts wait for the end of the minute", () => {
  const meter = meterAt(START);

  meter.count("createSecretSet", START + 1_000);
  assert.deepEqual(
    meter.saveDue(START + 1_000)?.map(({ used }) => used),
    [1],
  );

  meter.count("createSecretSet", START + 2_000);
  assert.equal(meter.saveDue(START + 2_000), null);

  meter.count("createSecretSet", START + MINUTE);
  assert.deepEqual(
    meter.saveDue(START + MINUTE)?.map(({ used }) => used),
    [3],
  );
});

test("a tier read after the object opened keeps the counts it already holds", () => {
  const meter = meterAt(START);
  meter.count("createSecretSet", START);
  meter.count("createSecretSet", START);

  meter.retier("Free", [{ measure: "Requests", window: "Hour", limit: 5 }], START + 1_000);

  const usage = meter.usage(START + 1_000);
  assert.equal(usage.tier, "Free");
  assert.deepEqual(
    usage.counters.map(({ used, limit }) => ({ used, limit })),
    [{ used: 2, limit: 5 }],
  );
});

test("a box that polls spends no writes, and is refused once the row budget is used up", () => {
  const rows = { rowsRead: 0, rowsWritten: 1 };
  const limits = [
    { measure: "Writes", window: "Hour", limit: 5 },
    { measure: "RowsWritten", window: "Hour", limit: 1 },
  ] as const;
  const meter = new UsageMeter("Configured", [...limits], [], [rows], START);

  meter.count("takeSteers", START);

  assert.deepEqual(
    meter.usage(START).counters.map(({ measure, used }) => [measure, used]),
    [
      ["Writes", 0],
      ["RowsWritten", 1],
    ],
  );
  const refused = (operation: string) => meter.spent(operation, START)?.measure;
  assert.deepEqual(["takeSteers", "serveConnectorToken", "turnInBox"].map(refused), [
    "RowsWritten",
    "RowsWritten",
    undefined,
  ]);
});
