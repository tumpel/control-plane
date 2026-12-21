import assert from "node:assert/strict";
import { test } from "node:test";
import { SnapshotRequestSchema } from "./harness/snapshots.ts";
import { TENANT_ID, World } from "./harness/world.ts";

test("a send to a stopping session waits Offered and runs once the session reads Stopped", async (t) => {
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
    reason: "HarnessExited",
    detail: "the harness was killed: out of memory",
    failedAt: new Date(Date.now()).toISOString(),
  });
  await world.call("stopSession", { tenantId: TENANT_ID, sessionId, cancelledBy: null, now: Date.now() });
  const request = SnapshotRequestSchema.parse(await host.next("SnapshotRequest"));
  assert.equal((await world.session(sessionId)).state, "Stopping");

  const resent = await world.sendTurn(sessionId, "resend the work");
  assert.equal((await world.turn(resent.turnId)).state, "Offered");
  assert.equal(host.received("TurnOffer").length, 0);

  await host.says({
    type: "SnapshotFailed",
    snapshotId: request.snapshotId,
    reason: "BoxNotFound",
    detail: "this host runs no box of the session",
    failedAt: new Date(Date.now()).toISOString(),
  });
  await world.settle();

  assert.equal(host.takeOffer().turnId, resent.turnId);
});

test("stopping a stopping session again with cancelTurn cancels the send that waits and snapshots the turn that ran", async (t) => {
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
    reason: "HarnessExited",
    detail: "the harness was killed: out of memory",
    failedAt: new Date(Date.now()).toISOString(),
  });
  await world.call("stopSession", { tenantId: TENANT_ID, sessionId, cancelledBy: null, now: Date.now() });
  await host.next("SnapshotRequest");
  const resent = await world.sendTurn(sessionId, "resend the work");

  await world.tick((world.settings.snapshotDeadlineSeconds + 1) * 1000);
  await world.call("stopSession", {
    tenantId: TENANT_ID,
    sessionId,
    cancelledBy: "owner@scenario.test",
    now: Date.now(),
  });
  await world.settle();

  const cancelled = await world.turn(resent.turnId);
  assert.equal(cancelled.state, "Failed");
  assert.equal(cancelled.reason, "Cancelled");
  assert.equal(SnapshotRequestSchema.parse(host.take("SnapshotRequest")).turnId, offer.turnId);
});

test("a host that reconnects while a send waits for the stop is told to tear the box down with its snapshot current", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  const { sessionId } = await world.startSession({
    prompt: "release the box after this turn",
    tags: [],
  });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.says({
    type: "TurnFailed",
    turnId: offer.turnId,
    reason: "HarnessExited",
    detail: "the harness was killed: out of memory",
    failedAt: new Date(Date.now()).toISOString(),
  });
  await world.call("stopSession", { tenantId: TENANT_ID, sessionId, cancelledBy: null, now: Date.now() });
  const resent = await world.sendTurn(sessionId, "resend the work");
  await host.answersSnapshot(sessionId);
  const teardown = await host.next("BoxTeardown");
  await host.beats();

  const back = await world.reconnect(host);
  back.quiet();
  await world.settle();

  assert.deepEqual(
    back.holdsWelcomed()?.map((hold) => [hold.sessionId, hold.snapshotCurrent]),
    [[sessionId, true]],
  );
  assert.deepEqual(back.received("BoxTeardown"), [teardown]);
  await back.says({ type: "BoxGone", sessionId, boxId: teardown.boxId });
  assert.equal((await back.next("TurnOffer")).turnId, resent.turnId);
});

test("a send cancelled while the stop snapshot is live leaves the snapshot reply to tear the box down", async (t) => {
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
    reason: "HarnessExited",
    detail: "the harness was killed: out of memory",
    failedAt: new Date(Date.now()).toISOString(),
  });
  await world.call("stopSession", { tenantId: TENANT_ID, sessionId, cancelledBy: null, now: Date.now() });
  const resent = await world.sendTurn(sessionId, "resend the work");
  await world.call("cancelTurn", {
    tenantId: TENANT_ID,
    turnId: resent.turnId,
    cancelledBy: "owner@scenario.test",
    now: Date.now(),
  });
  const cancelled = await world.turn(resent.turnId);
  assert.equal(cancelled.state, "Failed");
  assert.equal(cancelled.reason, "Cancelled");

  await host.answersSnapshot(sessionId);

  assert.equal((await host.next("BoxTeardown")).sessionId, sessionId);
  assert.equal(host.holds("SnapshotRequest"), false);
});
