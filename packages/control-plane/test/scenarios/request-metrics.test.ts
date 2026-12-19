import assert from "node:assert/strict";
import { test } from "node:test";
import type { MetricPoint, MetricSink } from "../../src/metrics-sink.ts";
import { World } from "./harness/world.ts";

const START = Date.parse("2026-11-23T10:00:30Z");

const recordingSink = (): { points: MetricPoint[]; sink: MetricSink } => {
  const points: MetricPoint[] = [];
  return { points, sink: { write: (point) => points.push(point) } };
};

test("worker fetch writes one controlplane.request.duration point per request with route, status class and elapsed ms", async (t) => {
  const { points, sink } = recordingSink();
  const world = await World.open({ start: START, vars: { METRIC_SINK: sink } });
  t.after(() => world.close());

  points.length = 0;
  const held = world.holdTenantCall("listPersonas");
  const listed = world.fetch(world.owner, "GET", "/v1/personas");
  await held.reached;
  await world.runtime.advance(35);
  held.release();
  assert.equal((await listed).status, 200);
  assert.deepEqual(points, [
    {
      index: "control-plane",
      metric: "controlplane.request.duration",
      at: START + 35,
      value: 35,
      dimensions: { route: "GET /v1/personas", status: "2xx" },
    },
  ]);

  points.length = 0;
  const registered = await fetch(`${world.origin}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "metrics-test", redirect_uris: ["https://client.example.test/cb"] }),
  });
  assert.equal(registered.status, 201, await registered.clone().text());
  const { client_id: clientId } = (await registered.json()) as { client_id: string };
  assert.deepEqual(points, [
    {
      index: "control-plane",
      metric: "controlplane.request.duration",
      at: START + 35,
      value: 0,
      dimensions: { route: "POST /oauth/register", status: "2xx" },
    },
  ]);

  points.length = 0;
  const redirect = await fetch(
    `${world.origin}/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent("https://client.example.test/cb")}`,
    { redirect: "manual" },
  );
  assert.equal(redirect.status, 303);
  assert.deepEqual(points, [
    {
      index: "control-plane",
      metric: "controlplane.request.duration",
      at: START + 35,
      value: 0,
      dimensions: { route: "GET /oauth/authorize", status: "3xx" },
    },
  ]);

  points.length = 0;
  const signedOut = await fetch(`${world.origin}/v1/whoami`);
  assert.equal(signedOut.status, 401);
  assert.deepEqual(points, [
    {
      index: "control-plane",
      metric: "controlplane.request.duration",
      at: START + 35,
      value: 0,
      dimensions: { route: "GET /v1/whoami", status: "4xx" },
    },
  ]);

  points.length = 0;
  const failedHold = world.holdTenantCall("listPersonas");
  const failed = world.fetch(world.owner, "GET", "/v1/personas");
  await failedHold.reached;
  await world.runtime.advance(19);
  failedHold.fail(new Error("tenant exploded"));
  assert.equal((await failed).status, 500);
  assert.deepEqual(points, [
    {
      index: "control-plane",
      metric: "controlplane.request.duration",
      at: START + 54,
      value: 19,
      dimensions: { route: "GET /v1/personas", status: "5xx" },
    },
  ]);

  points.length = 0;
  assert.equal((await fetch(`${world.origin}/healthz`)).status, 200);
  assert.equal((await world.fetch(world.owner, "GET", "/v1/sessions?limit=50")).status, 200);
  assert.equal((await fetch(`${world.origin}/no-such-route`)).status, 404);
  assert.deepEqual(points, [
    {
      index: "control-plane",
      metric: "controlplane.request.duration",
      at: START + 54,
      value: 0,
      dimensions: { route: "Unrouted", status: "2xx" },
    },
    {
      index: "control-plane",
      metric: "controlplane.request.duration",
      at: START + 54,
      value: 0,
      dimensions: { route: "Unrouted", status: "2xx" },
    },
    {
      index: "control-plane",
      metric: "controlplane.request.duration",
      at: START + 54,
      value: 0,
      dimensions: { route: "Unrouted", status: "4xx" },
    },
  ]);

  const metricsStore = world.tenantMetrics() as unknown as {
    ctx: { unblocked(): Promise<void>; storage: { sql: { exec(q: string): { toArray(): unknown[] } } } };
  };
  await metricsStore.ctx.unblocked();
  assert.deepEqual(
    metricsStore.ctx.storage.sql.exec("SELECT metric FROM metric WHERE metric LIKE 'controlplane.%'").toArray(),
    [],
  );
});
