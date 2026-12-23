import assert from "node:assert/strict";
import { test } from "node:test";
import { metricPointsOf } from "./metrics-store.ts";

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
