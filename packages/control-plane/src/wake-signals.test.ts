import assert from "node:assert/strict";
import { test } from "node:test";
import { wakeSignals } from "./wake-signals.ts";

const wakes = (sessionId: string, count: number) => Array.from({ length: count }, () => ({ sessionId }));
const limitsOf = (perSession: number, perTenant: number, hard = 100) => ({
  wakeTriggersPerSession: { soft: perSession, hard },
  wakeTriggersPerTenant: { soft: perTenant, hard },
});

const signalledAt = (steps: { from: number; to: number; soft: number; hard?: number }[]): number[] => {
  let signalled: ReadonlyMap<string, number> = new Map();
  return steps.flatMap(({ from, to, soft, hard }) => {
    const step = wakeSignals(signalled, "a", wakes("a", from), wakes("a", to), limitsOf(soft, 100, hard));
    signalled = step.signalled;
    return step.signals.map(({ used }) => used);
  });
};

test("a count signals on the step past its soft value, and not on the step that reaches it", () => {
  assert.deepEqual(
    signalledAt([
      { from: 0, to: 6, soft: 6 },
      { from: 6, to: 7, soft: 6 },
      { from: 7, to: 9, soft: 6 },
    ]),
    [7],
  );
});

test("a count that moves around its soft value signals once, and again only after it was at half of it", () => {
  assert.deepEqual(
    signalledAt([
      { from: 6, to: 7, soft: 6 },
      { from: 5, to: 8, soft: 6 },
      { from: 4, to: 9, soft: 6 },
      { from: 3, to: 5, soft: 6 },
      { from: 5, to: 10, soft: 6 },
    ]),
    [7, 10],
  );
});

test("a soft value lowered under the count signals on the next call that adds, and not on one that does not", () => {
  assert.deepEqual(
    signalledAt([
      { from: 0, to: 6, soft: 6 },
      { from: 6, to: 6, soft: 3 },
      { from: 6, to: 5, soft: 3 },
      { from: 5, to: 6, soft: 3 },
    ]),
    [6],
  );
});

test("a changed soft value signals again without a quiet count, also when it goes back", () => {
  assert.deepEqual(
    signalledAt([
      { from: 6, to: 7, soft: 6 },
      { from: 7, to: 9, soft: 10 },
      { from: 9, to: 11, soft: 10 },
      { from: 11, to: 12, soft: 10 },
      { from: 12, to: 13, soft: 6 },
    ]),
    [7, 11, 13],
  );
});

test("equal soft and hard values never signal, also with more than the hard value held", () => {
  assert.deepEqual(
    signalledAt([
      { from: 0, to: 6, soft: 6, hard: 6 },
      { from: 6, to: 6, soft: 3, hard: 3 },
      { from: 6, to: 4, soft: 3, hard: 3 },
    ]),
    [],
  );
});

test("a call past both limits signals each, and the tenant's signal lists the ten sessions that hold most", () => {
  const others = Array.from({ length: 11 }, (_, index) => wakes(`other-${index}`, index + 1)).flat();
  const { signals } = wakeSignals(new Map(), "a", others, [...others, ...wakes("a", 5)], limitsOf(4, 70));
  assert.deepEqual(
    signals.map(({ scope, used, soft }) => ({ scope, used, soft })),
    [
      { scope: "Session", used: 5, soft: 4 },
      { scope: "Tenant", used: 71, soft: 70 },
    ],
  );
  assert.deepEqual(
    signals.map(({ holders }) => holders.map(({ sessionId, used }) => `${sessionId}: ${used}`)),
    [
      ["a: 5"],
      [
        "other-10: 11",
        "other-9: 10",
        "other-8: 9",
        "other-7: 8",
        "other-6: 7",
        "other-5: 6",
        "other-4: 5",
        "a: 5",
        "other-3: 4",
        "other-2: 3",
      ],
    ],
  );
});
