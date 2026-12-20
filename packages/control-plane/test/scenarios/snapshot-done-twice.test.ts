import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { TurnSchema } from "@tumpel/schemas";
import { request as httpRequest } from "./harness/server.ts";
import { snapshotAsked, TENANT_ID } from "./harness/snapshots.ts";
import { UNMETERED, World } from "./harness/world.ts";

const resentWhileOut = async (world: World, lateReadFails: boolean) => {
  const first = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "build the tree", tags: [] });
  const offer = first.takeOffer();
  await first.claims(offer);
  await first.completes(offer);
  const request = snapshotAsked(first, session.sessionId);
  const work = "the work of the turn";
  await world.store.put(request.storageKey, work);

  const held = world.store.holdsRead(request.storageKey);
  const done = first.send({
    type: "SnapshotDone",
    snapshotId: request.snapshotId,
    sizeBytes: Buffer.byteLength(work),
    digest: createHash("sha256").update(work).digest("hex"),
  });
  await held.reached;
  const firstRun = world.restartHostChannel(first.hostId);
  const host = await world.reconnect(first);
  await host.acks(done);

  const sql = world.tenantStorage(TENANT_ID).sql;
  const snapshots = () =>
    sql
      .exec("SELECT snapshot_id, storage_key, size_bytes, updated_at FROM snapshots")
      .toArray()
      .map((row) => ({ ...row }));
  const replayed = snapshots();
  assert.deepEqual(
    replayed.map((row) => row.snapshot_id),
    [request.snapshotId],
  );
  const readTurn = async () => {
    const headers = { authorization: `Bearer ${world.owner.token}` };
    const response = await httpRequest(`${world.origin}/v1/turns/${offer.turnId}`, { headers });
    assert.equal(response.status, 200, await response.clone().text());
    return TurnSchema.parse(await response.json());
  };
  const turn = await readTurn();
  assert.equal(turn.state, "Completed");

  if (lateReadFails) {
    world.store.failure = { operation: "head", prefix: request.storageKey };
  }
  held.release();
  await firstRun;
  await world.settle();

  assert.deepEqual(snapshots(), replayed);
  assert.deepEqual(await readTurn(), turn);
  assert.equal(world.events(world.owner).filter((event) => event === "TurnCompleted").length, 1);
  assert.deepEqual(sql.exec("SELECT detail FROM snapshot_failures").toArray(), []);
  assert.deepEqual(host.received("SnapshotNotStored"), []);
};

test("a SnapshotDone resent after a host channel reset while the first run is still out stores the snapshot once", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  await resentWhileOut(world, false);
});

test("a first run whose object HEAD fails after the resent SnapshotDone stored the snapshot leaves snapshot and turn alone", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  await resentWhileOut(world, true);
});
