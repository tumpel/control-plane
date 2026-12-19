import assert from "node:assert/strict";
import { test } from "node:test";
import type { MetricPoint, MetricSink } from "../../src/metrics-sink.ts";
import { flight } from "./harness/runtime.ts";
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
});

test("a throwing operational sink preserves the HTTP response and reports the dropped point", async (t) => {
  const sink: MetricSink = {
    write: () => {
      throw new Error("sink unavailable");
    },
  };
  const world = await World.open({ vars: { METRIC_SINK: sink } });
  t.after(() => world.close());
  const error = t.mock.method(console, "error");

  const response = await world.fetch(world.owner, "GET", "/v1/personas");

  assert.equal(response.status, 200);
  assert.match(await response.text(), /"name":"Default"/);
  assert.deepEqual(
    error.mock.calls.map(({ arguments: [message] }) => message),
    ["MetricPointDropped: failed to write controlplane.request.duration"],
  );
});

test("a rejected issuer request records a 5xx and still rejects", async (t) => {
  const { points, sink } = recordingSink();
  const world = await World.open({
    start: START,
    vars: { METRIC_SINK: sink, ISSUER_HOSTNAME: "127.0.0.1" },
  });
  t.after(() => world.close());
  const prepare = world.db.prepare.bind(world.db);
  const failure = new Error("issuer keys unavailable");
  t.mock.method(world.db, "prepare", (sql: string) => {
    if (sql.includes('"issuer_keys"')) throw failure;
    return prepare(sql);
  });

  const response = await world.request("/.well-known/jwks.json");

  assert.equal(response.status, 500);
  assert.deepEqual(flight.faults.splice(0), [failure]);
  assert.deepEqual(
    points.map(({ metric, at, dimensions }) => ({ metric, at, status: dimensions.status })),
    [{ metric: "controlplane.request.duration", at: START, status: "5xx" }],
  );
});
