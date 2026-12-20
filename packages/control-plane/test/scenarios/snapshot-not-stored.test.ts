import assert from "node:assert/strict";
import { test } from "node:test";
import { failsSnapshot, sha256, snapshotAsked } from "./harness/snapshots.ts";
import { type Host, UNMETERED, World } from "./harness/world.ts";

const WORK = "the work of the turn";

const asked = async (world: World, host: Host): Promise<{ snapshotId: string; storageKey: string }> => {
  const session = await world.startSession({ prompt: "build the tree", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  return snapshotAsked(host, session.sessionId);
};

const uploads = async (world: World, request: { storageKey: string }): Promise<void> => {
  await world.store.put(request.storageKey, WORK);
};

const harnessFails = (host: Host, turnId: string) =>
  host.says({
    type: "TurnFailed",
    turnId,
    reason: "HarnessReportedError",
    detail: "the harness exited without a result",
    failedAt: new Date().toISOString(),
  });

const done = (host: Host, snapshotId: string) =>
  host.says({ type: "SnapshotDone", snapshotId, sizeBytes: Buffer.byteLength(WORK), digest: sha256(WORK) });

test("a SnapshotDone with no object sends one SnapshotNotStored Rejected", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const request = await asked(world, host);
  await done(host, request.snapshotId);
  await world.settle();

  assert.deepEqual(host.received("SnapshotNotStored"), [
    { type: "SnapshotNotStored", snapshotId: request.snapshotId, reason: "Rejected" },
  ]);
});

test("a SnapshotDone after its request failed sends one SnapshotNotStored RequestNotPending", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const request = await asked(world, host);
  await uploads(world, request);
  await failsSnapshot(host, request.snapshotId);
  await done(host, request.snapshotId);
  await world.settle();

  assert.deepEqual(host.received("SnapshotNotStored"), [
    { type: "SnapshotNotStored", snapshotId: request.snapshotId, reason: "RequestNotPending" },
  ]);
});

test("a stored snapshot sends no SnapshotNotStored, nor does its SnapshotDone sent again", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const request = await asked(world, host);
  await uploads(world, request);
  await done(host, request.snapshotId);
  await done(host, request.snapshotId);
  await world.settle();

  assert.deepEqual(host.received("SnapshotNotStored"), []);
});

test("a late snapshot of an older turn keeps a stopping box until the newer turn's snapshot is stored", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "build the tree", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await harnessFails(host, first.turnId);
  const older = snapshotAsked(host, session.sessionId);
  const newer = await world.sendTurn(session.sessionId, "build more of the tree");
  const offer = host.takeOffer();
  assert.equal(offer.turnId, newer.turnId);
  await host.claims(offer);
  await harnessFails(host, offer.turnId);
  await failsSnapshot(host, snapshotAsked(host, session.sessionId).snapshotId);
  const stopped = await world.fetch(world.owner, "POST", `/v1/sessions/${session.sessionId}/stop`);
  assert.ok(stopped.ok, `the stop answered ${stopped.status}`);

  await uploads(world, older);
  await done(host, older.snapshotId);
  await world.settle();

  assert.equal(host.holds("BoxTeardown"), false);
  assert.equal(snapshotAsked(host, session.sessionId).turnId, newer.turnId);
});
