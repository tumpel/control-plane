import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionSchema } from "@tumpel/schemas";
import { type Host, World } from "./harness/world.ts";

const SECOND = 1000;
const DISK_BYTES = 1_073_741_824;
const SHORT_OF_MEMORY = { memoryAvailableMib: 1000 };

const state = async (world: World, sessionId: string): Promise<string> => {
  const response = await world.fetch(world.owner, "GET", `/v1/sessions/${sessionId}`);
  assert.equal(response.status, 200, await response.clone().text());
  return SessionSchema.parse(await response.json()).state;
};

const idle = async (world: World, host: Host, prompt: string) => {
  const { sessionId } = await world.startSession({ prompt, tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.finishes(offer);
  return { sessionId, boxId: offer.boxId };
};

test("memory pressure suspends the Idle session whose turn ended earliest, one at a time, then evicts the Running turn that started last", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  host.quiet();
  const first = await idle(world, host, "ended first");
  await world.tick(SECOND);
  const second = await idle(world, host, "ended second");

  await host.reports(SHORT_OF_MEMORY);
  assert.deepEqual(host.take("BoxSuspend"), { type: "BoxSuspend", ...first });
  assert.equal(await state(world, first.sessionId), "Stopping");
  await host.reports(SHORT_OF_MEMORY);
  assert.equal(host.received("BoxSuspend").length, 0, "no second eviction starts while one is Stopping");

  await host.says({ type: "BoxSuspended", ...first, diskBytes: DISK_BYTES });
  assert.equal(await state(world, first.sessionId), "Suspended");
  await host.reports(SHORT_OF_MEMORY);
  assert.deepEqual(host.take("BoxSuspend"), { type: "BoxSuspend", ...second });
  await host.says({ type: "BoxSuspended", ...second, diskBytes: DISK_BYTES });
  assert.equal(await state(world, second.sessionId), "Suspended");

  await host.reports({ memoryAvailableMib: 30000 });
  const { sessionId } = await world.startSession({ prompt: "run under pressure", tags: [] });
  const running = host.takeOffer();
  await host.claims(running);
  await host.reports(SHORT_OF_MEMORY);
  const evicted = await world.turn(running.turnId);
  assert.equal(evicted.state, "Failed");
  assert.equal("reason" in evicted ? evicted.reason : null, "Evicted");
  assert.match("detail" in evicted ? evicted.detail : "", /ran short of memory with 1000 MiB free/);
  assert.deepEqual(host.take("TurnCancel"), { type: "TurnCancel", turnId: running.turnId });
  assert.equal(await state(world, sessionId), "Stopping");
  assert.equal(host.holds("SnapshotRequest"), false, "the snapshot waits until the host ends the turn");

  await host.says({
    type: "TurnFailed",
    turnId: running.turnId,
    reason: "Cancelled",
    detail: "the host ended the turn",
    failedAt: new Date().toISOString(),
  });
  assert.equal((await world.turn(running.turnId)).state, "Failed");
  await host.says({
    type: "TurnFailed",
    turnId: running.turnId,
    reason: "Cancelled",
    detail: "the host ended the turn",
    failedAt: new Date().toISOString(),
  });
  assert.equal(host.received("SnapshotRequest").length, 1, "a repeated TurnFailed asks for no second snapshot");
  await host.answersSnapshot(sessionId);
  assert.deepEqual(host.take("BoxSuspend"), { type: "BoxSuspend", sessionId, boxId: running.boxId });
  await host.says({ type: "BoxSuspended", sessionId, boxId: running.boxId, diskBytes: DISK_BYTES });
  assert.equal(await state(world, sessionId), "Suspended");
  assert.equal((await world.turn(running.turnId)).state, "Failed");
});

test("disk pressure stops the Suspended session suspended earliest and deletes its disk", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  host.quiet();
  const first = await idle(world, host, "suspended first");
  const second = await idle(world, host, "suspended second");
  await host.says({ type: "BoxSuspended", ...first, diskBytes: DISK_BYTES });
  await world.tick(SECOND);
  await host.says({ type: "BoxSuspended", ...second, diskBytes: DISK_BYTES });

  await host.reports({}, { diskAvailableMib: 1000, diskFloorMib: 4096 });
  assert.deepEqual(host.take("BoxTeardown"), { type: "BoxTeardown", ...first });
  assert.equal(host.received("BoxTeardown").length, 0);
  await host.says({ type: "BoxGone", ...first });
  assert.equal(await state(world, first.sessionId), "Stopped");
  assert.equal(await state(world, second.sessionId), "Suspended");
});

test("a legacy SuspendedDiskEvicted settles a retained disk whose teardown is Stopping, and a repeat after Stopped changes nothing", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  host.quiet();
  const retained = await idle(world, host, "suspend then evict");
  await host.says({ type: "BoxSuspended", ...retained, diskBytes: DISK_BYTES });
  const stopped = await world.fetch(world.owner, "POST", `/v1/sessions/${retained.sessionId}/stop`);
  assert.equal(stopped.status, 200, await stopped.clone().text());
  assert.deepEqual(host.take("BoxTeardown"), { type: "BoxTeardown", ...retained });

  await host.says({ type: "SuspendedDiskEvicted", ...retained, diskBytes: DISK_BYTES });
  assert.equal(await state(world, retained.sessionId), "Stopped");
  const due = () => world.tenantSql().exec("SELECT step, due_at FROM session_lifecycle_dues").toArray();
  const settled = due();
  await world.tick(SECOND);
  await host.says({ type: "SuspendedDiskEvicted", ...retained, diskBytes: DISK_BYTES });
  assert.equal(await state(world, retained.sessionId), "Stopped");
  assert.deepEqual(due(), settled);
});

test("disk pressure skips a retained disk whose teardown failed and stops the next one", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  host.quiet();
  const failed = await idle(world, host, "teardown fails");
  const next = await idle(world, host, "suspended next");
  await host.says({ type: "BoxSuspended", ...failed, diskBytes: DISK_BYTES });
  await world.tick(SECOND);
  await host.says({ type: "BoxSuspended", ...next, diskBytes: DISK_BYTES });

  await host.reports({}, { diskAvailableMib: 1000, diskFloorMib: 4096 });
  assert.deepEqual(host.take("BoxTeardown"), { type: "BoxTeardown", ...failed });
  await host.says({
    type: "BoxTeardownFailed",
    ...failed,
    reason: "BoxDirty",
    detail: "the box is busy",
    failedAt: new Date().toISOString(),
  });
  assert.equal(await state(world, failed.sessionId), "Suspended");

  await host.reports({}, { diskAvailableMib: 1000, diskFloorMib: 4096 });
  assert.deepEqual(host.take("BoxTeardown"), { type: "BoxTeardown", ...next });
  assert.equal(host.received("BoxTeardown").length, 0, "the failed disk waits for its next turn");
});

test("a person's stop while an evicted turn waits for the host holds the snapshot until the host ends the turn, then tears the box down", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  host.quiet();
  const { sessionId } = await world.startSession({ prompt: "run under pressure", tags: [] });
  const running = host.takeOffer();
  await host.claims(running);
  await host.reports(SHORT_OF_MEMORY);
  assert.deepEqual(host.take("TurnCancel"), { type: "TurnCancel", turnId: running.turnId });

  const stopped = await world.fetch(world.owner, "POST", `/v1/sessions/${sessionId}/stop`);
  assert.equal(stopped.status, 200, await stopped.clone().text());
  assert.equal(host.holds("SnapshotRequest"), false, "the snapshot waits until the host ends the turn");

  await host.says({
    type: "TurnFailed",
    turnId: running.turnId,
    reason: "Cancelled",
    detail: "the host ended the turn",
    failedAt: new Date().toISOString(),
  });
  await host.answersSnapshot(sessionId);
  assert.deepEqual(host.take("BoxTeardown"), { type: "BoxTeardown", sessionId, boxId: running.boxId });
  assert.equal(host.received("BoxSuspend").length, 0, "the person's stop tears the box down");
});
