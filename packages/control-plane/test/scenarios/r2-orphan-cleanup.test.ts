import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { CLAUDE_CODE_VERSION } from "../../src/harness-catalog.ts";
import { sha256, snapshotAsked, TENANT_ID, tree, uploadsChunks } from "./harness/snapshot-chunks.ts";
import { type Host, UNMETERED, World } from "./harness/world.ts";

const CLEANING = { limits: UNMETERED, vars: { R2_ORPHAN_CLEANUP: true } };

const keysUnder = async (world: World, prefix: string): Promise<string[]> =>
  (await world.store.list({ prefix })).objects.map((object) => object.key);

const oci = (config: string, layer: string): string =>
  JSON.stringify({ config: { digest: `sha256:${config}` }, layers: [{ digest: `sha256:${layer}` }] });

const storesTree = async (world: World, host: Host, name: string): Promise<{ sessionId: string; packs: string[] }> => {
  const session = await world.startSession({ prompt: `build ${name}`, tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  const request = snapshotAsked(host, session.sessionId);
  const chunks = tree(10, name);
  await uploadsChunks(world, host, request.snapshotId, chunks);
  const manifest = JSON.stringify({ entries: [], name });
  const digest = createHash("sha256").update(manifest).digest("hex");
  await world.store.put(`${TENANT_ID}/packs/${digest}`, manifest);
  const root = { digest, packDigest: digest, offset: 0, length: Buffer.byteLength(manifest) };
  await world.store.put(request.storageKey, JSON.stringify({ manifest: [root] }));
  await host.says({
    type: "SnapshotPacks",
    snapshotId: request.snapshotId,
    part: 2,
    packs: [{ packDigest: digest, sizeBytes: root.length }],
    chunks: [root],
    reusedPackDigests: [],
  });
  await host.says({ type: "SnapshotDone", snapshotId: request.snapshotId, uploadedBytes: 0, chunkCount: 11 });
  const packs = [...new Set([...chunks.map((chunk) => chunk.packDigest), digest])];
  return { sessionId: session.sessionId, packs: packs.map((pack) => `${TENANT_ID}/packs/${pack}`) };
};

test("dev release cleanup keeps live data and deletes orphaned objects", async (t) => {
  const world = await World.open(CLEANING);
  t.after(() => world.close());
  await world.releases.put(`oci/ClaudeCode/${CLAUDE_CODE_VERSION}/amd64/${"e".repeat(64)}`, oci("a", "f"));
  await world.releases.put(`oci/base/amd64/${"5".repeat(64)}`, oci("a", "9"));
  const host = await world.hostOnline("host-1");
  const live = await storesTree(world, host, "live");
  const archived = await storesTree(world, host, "archived");
  await world.call("archiveSession", { tenantId: TENANT_ID, sessionId: archived.sessionId, now: Date.now() });
  const persona = `${TENANT_ID}/persona-files/${sha256("persona")}`;
  const deadPersona = `tenant-dead/persona-files/${sha256("persona")}`;
  for (const key of [persona, deadPersona]) await world.store.put(key, "persona");
  const dead = ["tenant-dead/s1/snapshots/00000001-x", "tenant-dead/packs/p1", "tenant-dead/transcripts/s1/1.jsonl"];
  for (const key of dead) await world.store.put(key, "dead");
  await world.tick(1000);
  const passStart = Date.now();
  await world.tick(1000);
  const later = `${TENANT_ID}/packs/${sha256("later")}`;
  await world.store.put(later, "later");
  const liveTranscript = await keysUnder(world, `${TENANT_ID}/transcripts/${live.sessionId}/`);
  const liveSnapshot = await keysUnder(world, `${TENANT_ID}/${live.sessionId}/`);
  assert.ok(liveTranscript.length > 0 && liveSnapshot.length > 0, "the live session holds a transcript and a snapshot");
  assert.ok((await keysUnder(world, `${TENANT_ID}/transcripts/${archived.sessionId}/`)).length > 0);

  const before = (await keysUnder(world, "")).length;

  await world.noticesRelease(passStart);

  const after = (await keysUnder(world, "")).length;
  for (const key of [...liveTranscript, ...liveSnapshot, ...live.packs, persona, later]) {
    assert.notEqual(await world.store.head(key), null, `${key} stays`);
  }
  assert.deepEqual(await keysUnder(world, `${TENANT_ID}/transcripts/${archived.sessionId}/`), []);
  for (const key of archived.packs.filter((pack) => !live.packs.includes(pack))) {
    assert.equal(await world.store.head(key), null, `${key} of the archived session goes`);
  }
  assert.deepEqual(await keysUnder(world, "tenant-dead/"), [deadPersona], "persona files stay, even a dead tenant's");
  const record = JSON.parse((await (await world.releases.get("r2-orphan-cleanup.json"))?.text()) ?? "null");
  assert.equal(record.state, "Finished");
  assert.deepEqual([record.sessionObjects.deleted.count, record.sessionObjects.kept.count], [before - after, after]);

  await world.store.put("tenant-dead/packs/p2", "dead");
  await world.tick(1000);
  await world.noticesRelease(Date.now());
  assert.notEqual(await world.store.head("tenant-dead/packs/p2"), null, "a finished pass does not run again");
});

test("cleanup keeps an old pack while a session started after the cutoff has a snapshot upload open", async (t) => {
  const world = await World.open(CLEANING);
  t.after(() => world.close());
  await world.releases.put(`oci/ClaudeCode/${CLAUDE_CODE_VERSION}/amd64/${"e".repeat(64)}`, oci("a", "f"));
  await world.releases.put(`oci/base/amd64/${"5".repeat(64)}`, oci("a", "9"));
  const host = await world.hostOnline("host-1");
  const rewritten = `${TENANT_ID}/packs/${sha256("rewritten")}`;
  const goneTranscript = `${TENANT_ID}/transcripts/gone/1.jsonl`;
  await world.store.put(rewritten, "pack");
  await world.store.put(goneTranscript, "line");
  await world.tick(1000);
  const passStart = Date.now();
  await world.tick(1000);
  const session = await world.startSession({ prompt: "build while the cleanup runs", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  snapshotAsked(host, session.sessionId);

  await world.noticesRelease(passStart);

  assert.notEqual(await world.store.head(rewritten), null, "an old pack stays while an upload can still name it");
  assert.equal(await world.store.head(goneTranscript), null, "the pass still deletes other orphans");
});

test("a release after a killed pass resumes it at the saved key with the saved cutoff", async (t) => {
  const world = await World.open(CLEANING);
  t.after(() => world.close());
  await world.releases.put(`oci/ClaudeCode/${CLAUDE_CODE_VERSION}/amd64/${"e".repeat(64)}`, oci("a", "f"));
  await world.releases.put(`oci/base/amd64/${"5".repeat(64)}`, oci("a", "9"));
  await world.store.put("tenant-a/packs/p1", "done before the kill");
  await world.store.put("tenant-b/packs/p1", "next on the saved tenant");
  await world.tick(1000);
  const cutoff = Date.now();
  await world.tick(1000);
  await world.store.put("tenant-b/packs/p2", "after the saved cutoff");
  await world.store.put("tenant-c/packs/p1", "after the saved cutoff");
  const tally = { count: 3, bytes: 30 };
  const running = {
    state: "Running",
    startedAt: new Date(cutoff).toISOString(),
    tenant: "tenant-a",
    after: "tenant-a/packs/p1",
    sessionObjects: { bucket: "store", deleted: tally, kept: tally },
  };
  await world.releases.put("r2-orphan-cleanup.json", JSON.stringify(running));
  await world.tick(1000);

  await world.noticesRelease(Date.now());

  assert.notEqual(await world.store.head("tenant-a/packs/p1"), null, "the resumed pass starts after the saved key");
  assert.equal(await world.store.head("tenant-b/packs/p1"), null, "an orphan older than the saved cutoff goes");
  assert.notEqual(await world.store.head("tenant-b/packs/p2"), null, "an upload after the saved cutoff stays");
  assert.notEqual(await world.store.head("tenant-c/packs/p1"), null, "an upload after the saved cutoff stays");
  const record = JSON.parse((await (await world.releases.get("r2-orphan-cleanup.json"))?.text()) ?? "null");
  assert.deepEqual(
    [record.state, record.startedAt, record.sessionObjects.deleted.count],
    ["Finished", new Date(cutoff).toISOString(), 4],
  );
});

test("a pass killed on its first page resumes with its first cutoff and keeps an upload after it", async (t) => {
  const world = await World.open(CLEANING);
  t.after(() => world.close());
  await world.releases.put(`oci/ClaudeCode/${CLAUDE_CODE_VERSION}/amd64/${"e".repeat(64)}`, oci("a", "f"));
  await world.releases.put(`oci/base/amd64/${"5".repeat(64)}`, oci("a", "9"));
  await world.store.put("tenant-a/packs/p1", "orphan before the first cutoff");
  await world.tick(1000);
  const cutoff = Date.now();
  world.store.failure = { operation: "delete", prefix: "tenant-a/", error: new Error("the worker died") };

  await assert.rejects(world.noticesRelease(cutoff), /the worker died/);

  const killed = JSON.parse((await (await world.releases.get("r2-orphan-cleanup.json"))?.text()) ?? "null");
  assert.deepEqual([killed.state, killed.startedAt], ["Running", new Date(cutoff).toISOString()]);
  world.store.failure = null;
  await assert.rejects(world.settle(), /the worker died/, "the tenant whose delete failed resets");
  await world.tick(1000);
  await world.store.put("tenant-a/packs/p2", "upload between the two cutoffs");
  await world.tick(1000);

  await world.noticesRelease(Date.now());

  assert.equal(await world.store.head("tenant-a/packs/p1"), null, "the orphan older than the first cutoff goes");
  assert.notEqual(await world.store.head("tenant-a/packs/p2"), null, "the upload after the first cutoff stays");
  const record = JSON.parse((await (await world.releases.get("r2-orphan-cleanup.json"))?.text()) ?? "null");
  assert.deepEqual([record.state, record.startedAt], ["Finished", new Date(cutoff).toISOString()]);
});
