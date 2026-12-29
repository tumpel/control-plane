import assert from "node:assert/strict";
import { test } from "node:test";
import { fitsRecord, METRICS_LIMITS, metricBatches, metricPointsOf } from "./metrics-store.ts";

test("a turn point is written under the turn index and a sample under the tenant's own index", () => {
  const at = "2026-11-16T10:00:00Z";
  const points = metricPointsOf("tenant-1", {
    instruments: [],
    samples: [{ metric: "host.cpu.busy", at, value: 1, dimensions: {} }],
    turns: [{ metric: "turn.cost", at, value: 2, dimensions: {}, turnId: "turn-1", sessionId: "session-1" }],
  });
  assert.deepEqual(
    points.map(({ metric, index }) => [metric, index]),
    [
      ["host.cpu.busy", "tenant-1"],
      ["turn.cost", "turn:tenant-1"],
    ],
  );
});

test("a batch splits into parts that fit a queue message, keeps every declaration, and never parts a point from its own", () => {
  const instruments = Array.from({ length: 20 }, (_, at) => ({
    metric: `turn.step_${at}`,
    unit: "s",
    kind: "Turn" as const,
    description: "\u0001".repeat(16_384),
  }));
  const [declared] = instruments;
  assert.ok(declared);
  const dimensions = Object.fromEntries(
    Array.from({ length: 32 }, (_, at) => [`${at}`.padEnd(256, "k"), "\u0001".repeat(256)]),
  );
  const point = { at: "2026-11-16T10:00:00Z", value: 1, turnId: "turn", sessionId: "session" };
  const plain = { ...point, metric: declared.metric, dimensions: {} as Record<string, string> };
  const partsOf = (turns: (typeof plain)[]) => {
    const parts = metricBatches({ instruments, samples: [], turns }, METRICS_LIMITS);
    for (const part of parts) assert.ok(fitsRecord(part, METRICS_LIMITS) || part === parts.at(-1));
    assert.deepEqual(new Set(parts.flatMap((part) => part.instruments)), new Set(instruments));
    assert.deepEqual(
      parts.flatMap((part) => part.turns),
      turns,
    );
    return parts;
  };
  assert.ok(partsOf([]).every((part) => fitsRecord(part, METRICS_LIMITS)));
  const pair = { ...plain, dimensions };
  assert.deepEqual(partsOf([pair]).at(-1), { instruments: [declared], samples: [], turns: [pair] });
  const withPoint = partsOf([plain]).filter(({ turns }) => turns.length > 0);
  assert.deepEqual(withPoint, [{ instruments: [declared], samples: [], turns: [plain] }]);
});
