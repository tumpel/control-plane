import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { SnapshotRequestSchema } from "./harness/snapshots.ts";
import { TENANT_ID, World } from "./harness/world.ts";

test("a stop held by snapshots whose upload URLs expired unanswered asks the host again when stopped again, and reaches Stopped when the host holds no such box", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({ prompt: "lose the snapshot answer", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  const lost = [SnapshotRequestSchema.parse(host.take("SnapshotRequest")).snapshotId];
  const queued = await world.sendTurn(sessionId, "run after the lost snapshot");

  await world.call("stopSession", {
    tenantId: TENANT_ID,
    sessionId,
    cancelledBy: "owner@scenario.test",
    now: Date.now(),
  });
  await world.settle();
  for (const request of host.received("SnapshotRequest")) {
    lost.push(SnapshotRequestSchema.parse(request).snapshotId);
    host.take("SnapshotRequest");
  }
  assert.equal((await world.session(sessionId)).state, "Stopping");
  assert.equal((await world.turn(queued.turnId)).state, "Failed");

  await world.tick((world.settings.snapshotDeadlineSeconds + 1) * 1000);
  await world.call("stopSession", { tenantId: TENANT_ID, sessionId, cancelledBy: null, now: Date.now() });
  await world.settle();
  const failures = z.array(z.object({ reason: z.string() })).parse(
    world
      .tenantSql()
      .exec(`SELECT reason FROM snapshot_failures WHERE snapshot_id IN (${lost.map(() => "?").join(", ")})`, ...lost)
      .toArray(),
  );
  assert.deepEqual(
    failures.map((failure) => failure.reason),
    lost.map(() => "NotAnswered"),
  );
  const again = SnapshotRequestSchema.parse(host.take("SnapshotRequest"));
  assert.equal(again.sessionId, sessionId);
  await host.says({
    type: "SnapshotFailed",
    snapshotId: again.snapshotId,
    reason: "BoxNotFound",
    detail: "this host runs no box of the session",
    failedAt: new Date(Date.now()).toISOString(),
  });

  assert.equal((await world.session(sessionId)).state, "Stopped");
  assert.equal(host.received("BoxTeardown").length, 0);
});

test("a stop reissues an acknowledged snapshot request that has no answer", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({
    prompt: "release the box after this turn",
    tags: [],
  });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.says({
    type: "TurnFailed",
    turnId: offer.turnId,
    reason: "HarnessReportedError",
    detail: "ECONNRESET: The socket connection was closed unexpectedly",
    failedAt: new Date(Date.now()).toISOString(),
  });
  const request = await host.next("SnapshotRequest");
  await world.call("stopSession", { tenantId: TENANT_ID, sessionId, cancelledBy: null, now: Date.now() });
  await host.beats();
  assert.equal((await world.session(sessionId)).state, "Stopping");

  await world.call("stopSession", { tenantId: TENANT_ID, sessionId, cancelledBy: null, now: Date.now() });
  await world.settle();

  assert.deepEqual(await host.next("SnapshotRequest"), request);
  await host.says({
    type: "SnapshotFailed",
    snapshotId: request.snapshotId,
    reason: "BoxNotFound",
    detail: "this host runs no box of the session",
    failedAt: new Date(Date.now()).toISOString(),
  });
  assert.equal((await world.session(sessionId)).state, "Stopped");
});

test("a snapshot answer during a replay leaves no fresh request for a stopped box", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({
    prompt: "release the box after this turn",
    tags: [],
  });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.says({
    type: "TurnFailed",
    turnId: offer.turnId,
    reason: "HarnessReportedError",
    detail: "ECONNRESET: The socket connection was closed unexpectedly",
    failedAt: new Date(Date.now()).toISOString(),
  });
  const request = await host.next("SnapshotRequest");
  await world.call("stopSession", { tenantId: TENANT_ID, sessionId, cancelledBy: null, now: Date.now() });
  await host.beats();
  assert.equal((await world.session(sessionId)).state, "Stopping");

  const channel = world.hostChannel(host.hostId);
  const send = channel.send;
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let gated = true;
  channel.send = async (message) => {
    if (gated && message.type === "SnapshotRequest") {
      gated = false;
      reached.resolve();
      await released.promise;
    }
    return send.call(channel, message);
  };
  const stopping = world.call("stopSession", {
    tenantId: TENANT_ID,
    sessionId,
    cancelledBy: null,
    now: Date.now(),
  });
  try {
    await reached.promise;
    const failed = host.send({
      type: "SnapshotFailed",
      snapshotId: request.snapshotId,
      reason: "BoxNotFound",
      detail: "this host runs no box of the session",
      failedAt: new Date(Date.now()).toISOString(),
    });
    await host.acks(failed);
  } finally {
    released.resolve();
    channel.send = send;
  }
  await stopping;

  assert.equal((await world.session(sessionId)).state, "Stopped");
  assert.deepEqual(
    world.tenantSql().exec("SELECT snapshot_id FROM snapshot_requests WHERE session_id = ?", sessionId).toArray(),
    [],
  );
});

test("a stop held by a snapshot still inside its upload window leaves it alone when stopped again, and the host storing it completes the stop", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({ prompt: "upload a large box", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  await world.call("stopSession", {
    tenantId: TENANT_ID,
    sessionId,
    cancelledBy: "owner@scenario.test",
    now: Date.now(),
  });
  await world.settle();
  const asked = host.received("SnapshotRequest").length;

  await world.call("stopSession", { tenantId: TENANT_ID, sessionId, cancelledBy: null, now: Date.now() });
  await world.settle();

  assert.equal(host.received("SnapshotRequest").length, asked);
  assert.deepEqual(
    world.tenantSql().exec("SELECT snapshot_id FROM snapshot_failures WHERE session_id = ?", sessionId).toArray(),
    [],
  );
  assert.equal((await world.session(sessionId)).state, "Stopping");
  for (let answered = 0; answered < asked; answered += 1) await host.answersSnapshot(sessionId);
  const teardown = z.object({ boxId: z.string() }).parse(host.take("BoxTeardown"));
  await host.says({ type: "BoxGone", sessionId, boxId: teardown.boxId });

  assert.equal((await world.session(sessionId)).state, "Stopped");
});

test("a stop held by an expired turn snapshot and a live stop snapshot gives up the expired one when stopped again, and the live upload completes the stop", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({ prompt: "lose the turn snapshot", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  const lost = SnapshotRequestSchema.parse(host.take("SnapshotRequest"));
  await world.tick((world.settings.snapshotDeadlineSeconds + 1) * 1000);
  await world.call("stopSession", {
    tenantId: TENANT_ID,
    sessionId,
    cancelledBy: "owner@scenario.test",
    now: Date.now(),
  });
  await world.settle();
  const asked = host.received("SnapshotRequest").length;

  await world.call("stopSession", { tenantId: TENANT_ID, sessionId, cancelledBy: null, now: Date.now() });
  await world.settle();

  assert.equal(host.received("SnapshotRequest").length, asked);
  assert.deepEqual(
    z
      .array(z.object({ snapshot_id: z.string(), reason: z.string() }))
      .parse(
        world
          .tenantSql()
          .exec("SELECT snapshot_id, reason FROM snapshot_failures WHERE session_id = ?", sessionId)
          .toArray(),
      ),
    [{ snapshot_id: lost.snapshotId, reason: "NotAnswered" }],
  );
  for (let answered = 0; answered < asked; answered += 1) await host.answersSnapshot(sessionId);
  const teardown = z.object({ boxId: z.string() }).parse(host.take("BoxTeardown"));
  await host.says({ type: "BoxGone", sessionId, boxId: teardown.boxId });

  assert.equal((await world.session(sessionId)).state, "Stopped");
});
