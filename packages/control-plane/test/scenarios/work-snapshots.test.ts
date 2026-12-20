import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import {
  releasesBoxes,
  sha256,
  snapshotAsked,
  storageKeyOf,
  storesLegacySnapshot,
  TENANT_ID,
  tree,
} from "./harness/snapshots.ts";
import { type Host, UNMETERED, World } from "./harness/world.ts";

const OfferSchema = z.object({
  turnId: z.string(),
  sessionId: z.string(),
  boxId: z.string(),
  snapshots: z.array(z.object({ storageKey: z.string(), format: z.string() })),
  prebuildLayers: z.array(z.object({ storageKey: z.string(), digest: z.string() })),
});
const RestoreDownloadsSchema = z.object({
  reply: z.object({ type: z.literal("RestoreDownloads"), packs: z.array(z.object({ packDigest: z.string() })) }),
});

const offered = (host: Host) => OfferSchema.parse(host.take("TurnOffer"));

const listed = async (world: World, prefix: string): Promise<string[]> =>
  (await world.store.list({ prefix })).objects.map((object) => object.key);

const finishesTurn = async (host: Host, offer: z.infer<typeof OfferSchema>): Promise<void> => {
  await host.claims(offer as never);
  await host.finishes(offer as never);
};

const prebuildLayer = async (world: World, host: Host): Promise<{ storageKey: string; digest: string }> => {
  await world.startPrebuild();
  const build = offered(host);
  assert.deepEqual(build.prebuildLayers, [], "a prebuild's own box mounts no prebuild layer");
  await host.claims(build as never);
  await host.completes(build as never);
  const request = snapshotAsked(host, build.sessionId);
  assert.equal(request.capture, "Layer");
  assert.match(
    request.storageKey,
    new RegExp(`^${TENANT_ID}/${build.sessionId}/layer/00000001-${request.snapshotId}$`),
  );
  const body = "the prebuild's upper as one SquashFS";
  await host.uploadsSnapshot(request, body);
  await releasesBoxes(host);
  await world.holdsAgentCredentials();
  return { storageKey: request.storageKey, digest: sha256(body) };
};

const prebuildSessionId = (world: World): string =>
  z
    .object({ session_id: z.string() })
    .parse(world.tenantSql().exec("SELECT session_id FROM prebuild_sessions").toArray()[0]).session_id;

test("a turn stores its work as one object under work/ after one HEAD, and writes nothing under packs/", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({ prompt: "edit two files", tags: [] });
  const offer = offered(host);
  await host.claims(offer as never);
  await host.completes(offer as never);
  const request = snapshotAsked(host, sessionId);
  assert.equal(request.capture, "Work");
  assert.match(request.storageKey, new RegExp(`^${TENANT_ID}/${sessionId}/work/00000001-${request.snapshotId}$`));

  const heads = t.mock.method(world.store, "head");
  const gets = t.mock.method(world.store, "get");
  await host.uploadsSnapshot(request, "a work tar of a few kilobytes");
  assert.deepEqual(
    heads.mock.calls.map((call) => call.arguments[0]),
    [request.storageKey],
  );
  assert.equal(
    gets.mock.calls.filter((call) => String(call.arguments[0]).startsWith(`${TENANT_ID}/${sessionId}/work/`)).length,
    0,
    "the control plane reads no snapshot object",
  );
  heads.mock.restore();
  gets.mock.restore();

  assert.equal((await world.turn(offer.turnId)).state, "Completed");
  assert.equal(storageKeyOf(world, sessionId), request.storageKey);
  assert.deepEqual(await listed(world, `${TENANT_ID}/${sessionId}/`), [request.storageKey]);
  assert.deepEqual(await listed(world, `${TENANT_ID}/packs/`), []);
});

test("a SnapshotDone whose size object storage does not hold keeps the previous snapshot", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({ prompt: "edit a file", tags: [], boxRetention: "Warm" });
  await finishesTurn(host, offered(host));
  const previous = storageKeyOf(world, sessionId);

  await world.sendTurn(sessionId, "edit another file");
  const offer = offered(host);
  await host.claims(offer as never);
  await host.completes(offer as never);
  const request = snapshotAsked(host, sessionId);
  await world.store.put(request.storageKey, "short");
  await host.says({ type: "SnapshotDone", snapshotId: request.snapshotId, sizeBytes: 999, digest: sha256("x") });

  const notStored = z.object({ reason: z.string() }).parse(await host.next("SnapshotNotStored"));
  assert.equal(notStored.reason, "Rejected");
  assert.equal(storageKeyOf(world, sessionId), previous);
  assert.notEqual(await world.store.head(previous), null, "the previous snapshot's object stays");
});

test("a prebuild layer stays while a cold resume that offered it is in flight, though the session has its own snapshot", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const layer = await prebuildLayer(world, host);
  const { sessionId } = await world.startSession({ prompt: "start from the prebuild", tags: [] });
  const first = offered(host);
  await finishesTurn(host, first);
  await host.dropsIdleBox(first as never);
  await world.sendTurn(sessionId, "resume on a cold box");
  const resumed = offered(host);
  assert.deepEqual(
    resumed.prebuildLayers.map(({ storageKey }) => storageKey),
    [layer.storageKey],
  );

  await world.call("archiveSession", { tenantId: TENANT_ID, sessionId: prebuildSessionId(world), now: Date.now() });
  await world.tick(0);
  assert.notEqual(await world.store.head(layer.storageKey), null, "the layer stays for the resume in flight");
});

test("a Stopped session with an old snapshot restores through RestoreChunks, stores a Work snapshot, and leaves no old key", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({ prompt: "stop on the old format", tags: [] });
  const first = offered(host);
  await finishesTurn(host, first);
  await host.dropsIdleBox(first as never);
  const chunks = tree(3, "old upper");
  const legacy = await storesLegacySnapshot(world, sessionId, chunks);

  await world.sendTurn(sessionId, "resume after the switch");
  const resumed = offered(host);
  assert.deepEqual(
    resumed.snapshots.map(({ storageKey, format }) => ({ storageKey, format })),
    [{ storageKey: legacy, format: "LegacyRoot" }],
  );
  await host.claims(resumed as never);
  const downloads = RestoreDownloadsSchema.parse(
    await host.says({ type: "RestoreChunks", turnId: resumed.turnId, part: 1, chunks }),
  );
  assert.deepEqual(
    downloads.reply.packs.map((pack) => pack.packDigest),
    [...new Set(chunks.map((chunk) => chunk.packDigest))],
  );
  await host.finishes(resumed as never);

  await world.tick(0);
  const stored = storageKeyOf(world, sessionId);
  assert.match(stored, new RegExp(`^${TENANT_ID}/${sessionId}/work/`));
  assert.deepEqual(await listed(world, `${TENANT_ID}/${sessionId}/`), [stored]);
  assert.deepEqual(await listed(world, `${TENANT_ID}/packs/`), [], "the tenant's last old row took the packs");
});

test("the call that removes a tenant's last old snapshot row deletes its packs prefix, and an earlier one keeps it", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const sessions: string[] = [];
  for (const name of ["first", "second"]) {
    const { sessionId } = await world.startSession({ prompt: `stop the ${name} session`, tags: [] });
    const offer = offered(host);
    await finishesTurn(host, offer);
    await host.dropsIdleBox(offer as never);
    await storesLegacySnapshot(world, sessionId, tree(2, `${name} upper`));
    sessions.push(sessionId);
  }
  const [first = "", second = ""] = sessions;
  const packs = await listed(world, `${TENANT_ID}/packs/`);
  assert.equal(packs.length, 2);

  await world.call("archiveSession", { tenantId: TENANT_ID, sessionId: first, now: Date.now() });
  assert.deepEqual(await listed(world, `${TENANT_ID}/packs/`), packs, "the second session's old snapshot keeps them");

  await world.sendTurn(second, "resume the second session");
  const resumed = offered(host);
  await finishesTurn(host, resumed);
  await world.tick(0);
  assert.deepEqual(await listed(world, `${TENANT_ID}/packs/`), []);
});

test("archiving a session deletes exactly its work objects, and deleting it deletes its transcript", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const sessions: string[] = [];
  for (const name of ["archived", "kept"]) {
    const { sessionId } = await world.startSession({ prompt: `work on the ${name} session`, tags: [] });
    const offer = offered(host);
    await finishesTurn(host, offer);
    await host.dropsIdleBox(offer as never);
    sessions.push(sessionId);
  }
  const [archived = "", kept = ""] = sessions;
  const keptKey = storageKeyOf(world, kept);
  assert.equal((await listed(world, `${TENANT_ID}/${archived}/work/`)).length, 1);

  await world.call("archiveSession", { tenantId: TENANT_ID, sessionId: archived, now: Date.now() });
  await world.tick(0);
  assert.deepEqual(await listed(world, `${TENANT_ID}/${archived}/`), []);
  assert.deepEqual(await listed(world, `${TENANT_ID}/${kept}/`), [keptKey]);
  assert.notDeepEqual(await listed(world, `${TENANT_ID}/transcripts/${archived}/`), []);

  const deleted = await world.fetch(world.owner, "DELETE", `/v1/sessions/${archived}`);
  assert.ok(deleted.status < 300, await deleted.text());
  assert.deepEqual(await listed(world, `${TENANT_ID}/transcripts/${archived}/`), []);
  assert.deepEqual(await listed(world, `${TENANT_ID}/${kept}/`), [keptKey]);
});

const consumerFailsSnapshot = async (world: World, host: Host): Promise<{ sessionId: string; boxId: string }> => {
  const session = await world.startSession({ prompt: "start from the prebuild", tags: [] });
  const offer = offered(host);
  await host.claims(offer as never);
  await host.says({
    type: "TurnFailed",
    turnId: offer.turnId,
    reason: "HarnessReportedError",
    detail: "the harness reported an error",
    failedAt: new Date(Date.now()).toISOString(),
  });
  const request = snapshotAsked(host, session.sessionId);
  await host.says({
    type: "SnapshotFailed",
    snapshotId: request.snapshotId,
    reason: "UploadRejected",
    detail: "object storage refused the upload",
    failedAt: new Date(Date.now()).toISOString(),
  });
  return { sessionId: session.sessionId, boxId: offer.boxId };
};

test("a prebuild layer stays while a consumer has an open snapshot request and no snapshot", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const layer = await prebuildLayer(world, host);
  const session = await world.startSession({ prompt: "start from the prebuild", tags: [] });
  const offer = offered(host);
  await host.claims(offer as never);
  await host.completes(offer as never);
  snapshotAsked(host, session.sessionId);
  await world.restartTenant();

  await world.call("archiveSession", { tenantId: TENANT_ID, sessionId: prebuildSessionId(world), now: Date.now() });
  assert.notEqual(await world.store.head(layer.storageKey), null, "the layer stays for the open request");
});

test("a prebuild layer stays while a consumer is idle, holding its box, with no snapshot", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const layer = await prebuildLayer(world, host);
  const consumer = await consumerFailsSnapshot(world, host);
  assert.equal((await world.session(consumer.sessionId)).state, "Idle");
  await world.restartTenant();

  await world.call("archiveSession", { tenantId: TENANT_ID, sessionId: prebuildSessionId(world), now: Date.now() });
  assert.notEqual(await world.store.head(layer.storageKey), null, "the layer stays for the idle box");
});

test("a prebuild layer goes once its only consumer without a snapshot has lost its box", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const layer = await prebuildLayer(world, host);
  const consumer = await consumerFailsSnapshot(world, host);
  await host.says({ type: "BoxGone", sessionId: consumer.sessionId, boxId: consumer.boxId });
  assert.equal((await world.session(consumer.sessionId)).state, "Stopped");
  await world.restartTenant();

  await world.call("archiveSession", { tenantId: TENANT_ID, sessionId: prebuildSessionId(world), now: Date.now() });
  await world.tick(0);
  assert.equal(await world.store.head(layer.storageKey), null, "the layer goes with no box left to restore into");
});
