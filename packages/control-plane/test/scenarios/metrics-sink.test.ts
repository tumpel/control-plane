import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import type { MetricPoint, MetricSink } from "../../src/metrics-sink.ts";
import type { MetricBatch } from "../../src/metrics-store.ts";
import { Runtime } from "./harness/runtime.ts";

register("./harness/hooks.mjs", import.meta.url);

const { TenantMetrics } = (await import(new URL("../../src/tenant-metrics.ts", import.meta.url).href)) as {
  TenantMetrics: new (ctx: never, env: never) => { record(batch: MetricBatch): Promise<void> };
};

const START = Date.parse("2026-11-21T19:00:00Z");

test("TenantMetrics.record writes each sample and turn point to the configured MetricSink", async (t) => {
  const runtime = new Runtime(START);
  t.after(() => runtime.close());
  const recorded: MetricPoint[] = [];
  const sink: MetricSink = { write: (point) => recorded.push(point) };
  let analyticsCalls = 0;
  const tenants = runtime.namespace(TenantMetrics, () => ({
    METRICS: {
      writeDataPoint: () => {
        analyticsCalls += 1;
      },
    },
    METRIC_SINK: sink,
    METRICS_DATASET: "tumpel_metrics",
  }));
  const metrics = tenants.getByName("tenant-sink");

  await metrics.record({
    instruments: [
      { metric: "host.cpu.busy", unit: "1", kind: "Sample", description: "Host CPU busy share" },
      { metric: "turn.cost", unit: "uUSD", kind: "Turn", description: "Cost of a turn" },
    ],
    samples: [
      {
        metric: "host.cpu.busy",
        at: new Date(START).toISOString(),
        value: 0.42,
        dimensions: { hostId: "host-1" },
      },
    ],
    turns: [
      {
        metric: "turn.cost",
        at: new Date(START + 1_500).toISOString(),
        value: 120,
        dimensions: { harness: "Pi", model: "opus" },
        turnId: "turn-1",
        sessionId: "session-1",
      },
    ],
  });

  assert.equal(analyticsCalls, 0);
  assert.deepEqual(recorded, [
    {
      index: "tenant-sink",
      metric: "host.cpu.busy",
      at: START,
      value: 0.42,
      dimensions: { hostId: "host-1" },
    },
    {
      index: "tenant-sink",
      metric: "turn.cost",
      at: START + 1_500,
      value: 120,
      dimensions: { harness: "Pi", model: "opus" },
      turn: { turnId: "turn-1", sessionId: "session-1" },
    },
  ]);
});
