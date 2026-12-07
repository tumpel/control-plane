import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ChannelProtocol, TurnSchema } from "@tumpel/schemas";
import { request as httpRequest } from "./harness/server.ts";
import { snapshotAsked, TENANT_ID } from "./harness/snapshot-chunks.ts";
import { UNMETERED, World } from "./harness/world.ts";

const resentWhileOut = async (world: World, lateReadFails: boolean) => {
  const first = await world.online(world.owner, "host-1", { protocolVersion: ChannelProtocol.Version });
  const session = await world.startSession({ prompt: "build the tree", tags: [] });
  const offer = first.takeOffer();
  await first.claims(offer);
  await first.completes(offer);
  const request = snapshotAsked(first, session.sessionId);
  const manifest = JSON.stringify({ entries: [] });
  const digest = createHash("sha256").update(manifest).digest("hex");
  const root = { digest, packDigest: digest, offset: 0, length: manifest.length };
  await first.says({
    type: "SnapshotPacks",
    snapshotId: request.snapshotId,
    part: 1,
    packs: [{ packDigest: digest, sizeBytes: manifest.length }],
    chunks: [root],
    reusedPackDigests: [],
  });
  await world.store.put(`${TENANT_ID}/packs/${digest}`, manifest);
  await world.store.put(request.storageKey, JSON.stringify({ manifest: [root] }));

  const held = world.store.holdsGet(request.storageKey);
  const done = first.send({
    type: "SnapshotDone",
    snapshotId: request.snapshotId,
    uploadedBytes: manifest.length,
    chunkCount: 1,
  });
  await held.reached;
  const firstRun = world.restartHostChannel(first.hostId);
  const host = await world.reconnect(first, { connected: "Challenged" });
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
    world.store.failure = { operation: "get", prefix: request.storageKey, error: new Error("R2 is unreachable") };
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

test("a first run whose root read fails after the resent SnapshotDone stored the snapshot leaves snapshot and turn alone", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  await resentWhileOut(world, true);
});

test("a stored snapshot's draft goes with its root when a later snapshot of the session releases it", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "build the tree", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.finishes(offer);
  const sql = world.tenantStorage(TENANT_ID).sql;
  const [stored] = sql.exec("SELECT storage_key FROM snapshots").toArray();
  const earlier = String(stored?.storage_key);
  assert.notEqual(await world.store.get(`${earlier}.draft`), null);

  const later = await world.sendTurn(session.sessionId, "change the tree");
  const next = host.takeOffer();
  assert.equal(next.turnId, later.turnId);
  await host.claims(next);
  await host.finishes(next);
  await world.settle();

  assert.equal(await world.store.get(earlier), null);
  assert.equal(await world.store.get(`${earlier}.draft`), null);
});
