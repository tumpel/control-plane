import assert from "node:assert/strict";
import { test } from "node:test";
import { CloseCode } from "@tumpel/schemas";
import { MAX_HOST_FRAME_BYTES } from "../../src/channel/control.ts";
import type { MetricPoint, MetricSink } from "../../src/metrics-sink.ts";
import { LIMITS, TENANT_ID, World } from "./harness/world.ts";

const FRAME_INDEX = `control-plane:${TENANT_ID}`;
const START = Date.parse("2026-11-23T10:00:30Z");

const recordingSink = (): { points: MetricPoint[]; sink: MetricSink } => {
  const points: MetricPoint[] = [];
  return { points, sink: { write: (point) => points.push(point) } };
};

const framePoints = (points: readonly MetricPoint[]): MetricPoint[] =>
  points.filter(({ metric }) => metric.startsWith("controlplane.frame."));

const snapshotFailed = (snapshotId: string) => ({
  type: "SnapshotFailed" as const,
  snapshotId,
  reason: "BoxNotFound" as const,
  detail: "no box",
  failedAt: "2026-11-23T10:00:00+00:00",
});

test("forwarded host frames write one duration point with frameType and outcome, after forwarding completes", async (t) => {
  const { points, sink } = recordingSink();
  const world = await World.open({ start: START, vars: { METRIC_SINK: sink } });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.quiet();
  await world.startSession({ prompt: "emit frame metrics", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await world.settle();

  points.length = 0;
  const storedHold = world.holdTenantCall("hostMessage");
  host.send({ type: "TurnLines", turnId: offer.turnId, firstLineSeq: 1, lines: ['{"type":"assistant","n":1}'] });
  await storedHold.reached;
  await world.runtime.advance(42);
  assert.deepEqual(framePoints(points), []);
  storedHold.release();
  await world.settle();

  assert.deepEqual(framePoints(points), [
    {
      index: FRAME_INDEX,
      metric: "controlplane.frame.duration",
      at: START + 42,
      value: 42,
      dimensions: { frameType: "TurnLines", outcome: "Stored" },
    },
  ]);

  points.length = 0;
  const refusedHold = world.holdTenantCall("hostMessage");
  host.send({ type: "TurnLines", turnId: "unknown-turn", firstLineSeq: 1, lines: ['{"type":"assistant","n":2}'] });
  await refusedHold.reached;
  await world.runtime.advance(11);
  assert.deepEqual(framePoints(points), []);
  refusedHold.release();
  await host.refusal();
  await world.settle();

  assert.deepEqual(framePoints(points), [
    {
      index: FRAME_INDEX,
      metric: "controlplane.frame.duration",
      at: START + 53,
      value: 11,
      dimensions: { frameType: "TurnLines", outcome: "Refused" },
    },
    {
      index: FRAME_INDEX,
      metric: "controlplane.frame.refused",
      at: START + 53,
      value: 1,
      dimensions: { frameType: "TurnLines", reason: "Tenant" },
    },
  ]);

  points.length = 0;
  const resetHold = world.holdTenantCall("hostMessage");
  host.send(snapshotFailed("snap-reset"));
  await resetHold.reached;
  await world.runtime.advance(17);
  resetHold.fail(Object.assign(new Error("Durable Object reset"), { durableObjectReset: true }));
  await host.refusal();
  await world.settle();

  assert.deepEqual(framePoints(points), [
    {
      index: FRAME_INDEX,
      metric: "controlplane.frame.duration",
      at: START + 70,
      value: 17,
      dimensions: { frameType: "SnapshotFailed", outcome: "Reset" },
    },
    {
      index: FRAME_INDEX,
      metric: "controlplane.frame.refused",
      at: START + 70,
      value: 1,
      dimensions: { frameType: "SnapshotFailed", reason: "Tenant" },
    },
  ]);

  points.length = 0;
  const unstoredHold = world.holdTenantCall("hostMessage");
  host.send(snapshotFailed("snap-unstored"));
  await unstoredHold.reached;
  await world.runtime.advance(23);
  unstoredHold.fail(Object.assign(new Error("transient network error"), { retryable: true }));
  const closed = await host.closed();
  await world.settle();

  assert.equal(closed.code, CloseCode.StoreFailed);
  assert.deepEqual(framePoints(points), [
    {
      index: FRAME_INDEX,
      metric: "controlplane.frame.duration",
      at: START + 93,
      value: 23,
      dimensions: { frameType: "SnapshotFailed", outcome: "Unstored" },
    },
  ]);
});

test("protocol-refused and rate-limited host frames each write one controlplane.frame.refused point with closed dimensions", async (t) => {
  const { points, sink } = recordingSink();
  const world = await World.open({
    start: START,
    limits: { ...LIMITS, hostFramesPerMinute: 2 },
    vars: { METRIC_SINK: sink },
  });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.quiet();

  world.hibernateHostChannel(host.hostId);
  const d1 = t.mock.method(world.db, "prepare");
  points.length = 0;
  host.send({
    type: "TurnLines",
    turnId: "turn-oversize",
    firstLineSeq: 1,
    lines: ["x".repeat(MAX_HOST_FRAME_BYTES)],
  });
  await host.refusal();
  await world.settle();

  assert.deepEqual(framePoints(points), [
    {
      index: FRAME_INDEX,
      metric: "controlplane.frame.refused",
      at: START,
      value: 1,
      dimensions: { frameType: "TurnLines", reason: "Protocol" },
    },
  ]);

  points.length = 0;
  host.raw({
    type: "Frame",
    seq: host.carried().sent + 1,
    ack: 0,
    message: { type: "InventedFreeTextType12345" },
  });
  await host.refusal();
  await world.settle();

  assert.deepEqual(framePoints(points), [
    {
      index: FRAME_INDEX,
      metric: "controlplane.frame.refused",
      at: START,
      value: 1,
      dimensions: { frameType: "Unknown", reason: "Protocol" },
    },
  ]);

  assert.equal(d1.mock.callCount(), 0);
  const seqAfterProtocol = host.carried().sent + 1;
  host.raw({ type: "Frame", seq: seqAfterProtocol + 1, ack: 0, message: snapshotFailed("snap-ok-1") });
  host.raw({ type: "Frame", seq: seqAfterProtocol + 2, ack: 0, message: snapshotFailed("snap-ok-2") });
  await world.settle();

  world.hibernateHostChannel(host.hostId);
  d1.mock.resetCalls();
  points.length = 0;
  host.raw({
    type: "Frame",
    seq: seqAfterProtocol + 3,
    ack: 0,
    message: { type: "TurnLines", turnId: "turn-limited", firstLineSeq: 1, lines: ["line"] },
  });
  await world.settle();

  assert.deepEqual(host.rateLimited(), [seqAfterProtocol + 3]);
  assert.equal(d1.mock.callCount(), 0);
  assert.deepEqual(framePoints(points), [
    {
      index: FRAME_INDEX,
      metric: "controlplane.frame.refused",
      at: START,
      value: 1,
      dimensions: { frameType: "TurnLines", reason: "RateLimited" },
    },
  ]);
});

test("a throwing operational sink preserves the frame refusal and ACK", async (t) => {
  const sink: MetricSink = {
    write: (point) => {
      if (point.metric.startsWith("controlplane.frame.")) throw new Error("sink unavailable");
    },
  };
  const world = await World.open({ start: START, vars: { METRIC_SINK: sink } });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.quiet();
  const error = t.mock.method(console, "error");

  const seq = host.send({ type: "TurnLines", turnId: "unknown-turn", firstLineSeq: 1, lines: ["line"] });
  await world.settle();

  assert.match((await host.refusal()).reason, /unknown-turn/);
  assert.equal(host.acknowledgedSeq(), seq);
  assert.deepEqual(
    error.mock.calls
      .map(({ arguments: [message] }) => message)
      .filter((message) => String(message).startsWith("MetricPointDropped")),
    [
      "MetricPointDropped: failed to write controlplane.frame.duration",
      "MetricPointDropped: failed to write controlplane.frame.refused",
    ],
  );
});

test("a failed cold tenant lookup refuses and acknowledges the frame or closes for resending", async (t) => {
  const world = await World.open({ start: START });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.quiet();
  const prepare = world.db.prepare.bind(world.db);
  let lookupError: Error = new Error("host routing unavailable");
  t.mock.method(world.db, "prepare", (query: string) => {
    const statement = prepare(query);
    if (query.startsWith('select "tenant_id" from "hosts" where ')) {
      t.mock.method(statement, "raw", async () => {
        throw lookupError;
      });
    }
    return statement;
  });
  world.hibernateHostChannel(host.hostId);

  const refused = host.send(snapshotFailed("snap-refused"));
  await world.settle();
  assert.match((await host.refusal()).reason, /host routing unavailable/);
  assert.equal(host.acknowledgedSeq(), refused);

  lookupError = Object.assign(new Error("host routing temporarily unavailable"), { retryable: true });
  const unstored = host.send(snapshotFailed("snap-unstored"));
  await world.settle();
  assert.equal((await host.closed()).code, CloseCode.StoreFailed);
  assert.deepEqual(host.unackedSeqs(), [unstored]);
});
