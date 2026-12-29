import assert from "node:assert/strict";
import { test } from "node:test";
import { wakeSignals } from "./wake-signals.ts";

const wakes = (sessionId: string, count: number) => Array.from({ length: count }, () => ({ sessionId }));

const signalledAt = (steps: { from: number; to: number }[]): number[] => {
  let signalled: ReadonlySet<string> = new Set();
  return steps.flatMap(({ from, to }) => {
    const step = wakeSignals(signalled, "a", wakes("a", from), wakes("a", to));
    signalled = step.signalled;
    return step.signals.map(({ used }) => used);
  });
};

test("a count signals on the step past its soft value, and not on the step that reaches it", () => {
  assert.deepEqual(
    signalledAt([
      { from: 17, to: 18 },
      { from: 18, to: 19 },
      { from: 19, to: 21 },
    ]),
    [19],
  );
});

test("a count that moves around its soft value signals once, and again only after it was at half of it", () => {
  assert.deepEqual(
    signalledAt([
      { from: 18, to: 19 },
      { from: 19, to: 10 },
      { from: 10, to: 20 },
      { from: 20, to: 10 },
      { from: 10, to: 9 },
      { from: 9, to: 17 },
      { from: 17, to: 22 },
    ]),
    [19, 22],
  );
});

test("a call past both limits signals each, and the tenant's signal lists the ten sessions that hold most", () => {
  const others = [1, 2, 3, 4, 5, 6, 7, 8, 9, 7].flatMap((count, index) => wakes(`other-${index}`, count));
  const before = [...others, ...wakes("a", 17)];
  const { signals } = wakeSignals(new Set(), "a", before, [...before, ...wakes("a", 2)]);
  assert.deepEqual(
    signals.map(({ scope, used, soft, hard }) => ({ scope, used, soft, hard })),
    [
      { scope: "Session", used: 19, soft: 18, hard: 30 },
      { scope: "Tenant", used: 71, soft: 70, hard: 120 },
    ],
  );
  assert.deepEqual(
    signals.map(({ holders }) => holders.map(({ sessionId, used }) => `${sessionId}: ${used}`)),
    [
      ["a: 19"],
      [
        "a: 19",
        "other-8: 9",
        "other-7: 8",
        "other-6: 7",
        "other-9: 7",
        "other-5: 6",
        "other-4: 5",
        "other-3: 4",
        "other-2: 3",
        "other-1: 2",
      ],
    ],
  );
});
