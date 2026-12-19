import assert from "node:assert/strict";
import { test } from "node:test";
import { MetricSeriesSetSchema, TenantMetricCatalogSchema } from "@tumpel/schemas";
import type { MetricPoint, MetricSink } from "../../src/metrics-sink.ts";
import { TENANT_ID, World } from "./harness/world.ts";

const START = Date.parse("2026-11-21T19:00:00Z");

test("TenantMetrics.record writes each sample and turn point to the configured MetricSink", async (t) => {
  const recorded: MetricPoint[] = [];
  const sink: MetricSink = { write: (point) => recorded.push(point) };
  const world = await World.open({ start: START, vars: { METRIC_SINK: sink } });
  t.after(() => world.close());
  recorded.length = 0;

  const metrics = world.tenantMetrics();
  await world.settle();
  metrics.record({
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

  assert.deepEqual(world.dataPoints, []);
  assert.deepEqual(recorded, [
    {
      index: TENANT_ID,
      metric: "host.cpu.busy",
      at: START,
      value: 0.42,
      dimensions: { hostId: "host-1" },
    },
    {
      index: TENANT_ID,
      metric: "turn.cost",
      at: START + 1_500,
      value: 120,
      dimensions: { harness: "Pi", model: "opus" },
      turn: { turnId: "turn-1", sessionId: "session-1" },
    },
  ]);
});

test("tenant catalog and series only see host points when an operational metric shares the name", async (t) => {
  const world = await World.open({
    start: START,
    vars: { METRICS_ACCOUNT_ID: "scenario", METRICS_READ_TOKEN: "scenario" },
  });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.quiet();

  const metric = "controlplane.frame.duration";
  const instrument = { metric, kind: "Sample" as const, unit: "ms", description: "Host frame duration" };
  host.measures({
    instruments: [instrument],
    samples: [{ metric, at: new Date(START).toISOString(), value: 12, dimensions: {} }],
    turns: [],
  });
  host.heartbeatWith(host.holding());
  await host.heartbeatAnswered();
  const seq = host.send({ type: "TurnLines", turnId: "unknown-turn", firstLineSeq: 1, lines: ["line"] });
  await host.acks(seq);
  await world.settle();
  assert.equal(world.dataPoints.filter(({ blobs }) => blobs?.[0] === metric).length, 2);

  const outbound = globalThis.fetch.bind(globalThis);
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    if (input !== "https://api.cloudflare.com/client/v4/accounts/scenario/analytics_engine/sql") {
      return outbound(input, init);
    }
    const sql = init?.body;
    assert.ok(typeof sql === "string");
    const index = /\bindex1 = '([^']+)'/.exec(sql)?.[1];
    const name = /\bblob1 = '([^']+)'/.exec(sql)?.[1];
    assert.ok(index);
    const rows = world.dataPoints.filter(
      ({ indexes, blobs }) => indexes[0] === index && (name === undefined || blobs[0] === name),
    );
    const data = rows.map(({ blobs: [metric, dimensions], doubles: [value, , side, bin] }) =>
      name === undefined
        ? { metric, dimensions }
        : { bucket: 0, side, bin, weight: 1, total: value, low: value, high: value },
    );
    return Promise.resolve(Response.json({ data }));
  });

  const window = new URLSearchParams({
    from: "2026-11-21T19:00:00+00:00",
    to: "2026-11-21T19:01:00+00:00",
  });
  const catalog = await world.fetch(world.owner, "GET", `/v1/metrics?${window}`);
  assert.equal(catalog.status, 200, await catalog.clone().text());
  assert.deepEqual(TenantMetricCatalogSchema.parse(await catalog.json()).metrics, [
    { ...instrument, facets: [{ dimension: "hostId", values: [{ value: host.hostId, seriesCount: 1 }] }] },
  ]);

  const series = await world.fetch(world.owner, "GET", `/v1/metrics/${metric}/series?${window}&bucket=Minute`);
  assert.equal(series.status, 200, await series.clone().text());
  const { series: groups } = MetricSeriesSetSchema.parse(await series.json());
  assert.deepEqual(
    groups.flatMap(({ points }) => points.map(({ count, sum }) => ({ count, sum }))),
    [{ count: 1, sum: 12 }],
  );
});
