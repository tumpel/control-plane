import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { PersonaSchema } from "@tumpel/schemas";
import { CLAUDE_CODE_VERSION } from "../../src/harness-catalog.ts";
import { sha256, snapshotAsked, TENANT_ID, tree, uploadsChunks } from "./harness/snapshot-chunks.ts";
import { type Host, UNMETERED, World } from "./harness/world.ts";

const HOUR_MS = 60 * 60_000;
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

test("a cleanup pass keeps a live session's snapshot, packs and transcript and a later upload, and deletes an archived session's, a dead tenant's and a stale release artifact", async (t) => {
  const world = await World.open(CLEANING);
  t.after(() => world.close());
  const images = `images/ClaudeCode/${CLAUDE_CODE_VERSION}/amd64`;
  await world.releases.put(`oci/ClaudeCode/${CLAUDE_CODE_VERSION}/amd64/${"e".repeat(64)}`, oci("a", "f"));
  await world.releases.put(`oci/base/amd64/${"5".repeat(64)}`, oci("a", "9"));
  await world.releases.put(`${images}/${"b".repeat(64)}`, "current image");
  await world.releases.put(`${images}/${"7".repeat(64)}`, "stale image");
  await world.tick(25 * HOUR_MS);
  const host = await world.hostOnline("host-1");
  const live = await storesTree(world, host, "live");
  const archived = await storesTree(world, host, "archived");
  await world.call("archiveSession", { tenantId: TENANT_ID, sessionId: archived.sessionId, now: Date.now() });
  const [defaults] = PersonaSchema.array().parse(await (await world.fetch(world.owner, "GET", "/v1/personas")).json());
  assert.ok(defaults);
  const { name, harness, secretSetId } = defaults;
  const files = [
    { source: "Inline", path: ".claude/CLAUDE.md", content: Buffer.from("Answer briefly.").toString("base64") },
  ];
  const written = await world.fetch(
    world.owner,
    "PUT",
    `/v1/personas/${defaults.personaId}`,
    JSON.stringify({ name, harness, secretSetId, connectorIds: [], files }),
  );
  assert.equal(written.status, 200, await written.clone().text());
  const persona = `${TENANT_ID}/persona-files/${sha256("Answer briefly.")}`;
  assert.notEqual(await world.store.head(persona), null, "the persona write stores its file");
  const unnamedPersonaFile = `${TENANT_ID}/persona-files/${sha256("unnamed")}`;
  await world.store.put(unnamedPersonaFile, "unnamed");
  const dead = [
    "tenant-dead/s1/snapshots/00000001-x",
    "tenant-dead/packs/p1",
    "tenant-dead/transcripts/s1/1.jsonl",
    `tenant-dead/persona-files/${sha256("Answer briefly.")}`,
  ];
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
  assert.deepEqual(await keysUnder(world, `${TENANT_ID}/${archived.sessionId}/`), []);
  for (const key of archived.packs.filter((pack) => !live.packs.includes(pack))) {
    assert.equal(await world.store.head(key), null, `${key} of the archived session goes`);
  }
  assert.deepEqual(await keysUnder(world, "tenant-dead/"), []);
  assert.equal(await world.store.head(unnamedPersonaFile), null, "a persona file no persona names goes");
  assert.equal(await world.releases.head(`${images}/${"7".repeat(64)}`), null, "the stale release artifact goes");
  assert.notEqual(await world.releases.head(`${images}/${"b".repeat(64)}`), null, "the current image stays");
  const record = JSON.parse((await (await world.releases.get("r2-orphan-cleanup.json"))?.text()) ?? "null");
  assert.deepEqual([record.store.deleted.count, record.store.kept.count], [before - after, after]);
  assert.equal(record.releases.deleted.count, 1, "the record counts the stale release artifact");

  await world.store.put("tenant-dead/packs/p2", "dead");
  await world.tick(1000);
  await world.noticesRelease(Date.now());
  assert.notEqual(await world.store.head("tenant-dead/packs/p2"), null, "a finished pass does not run again");
});

test("an old pack that a session started during the pass reuses stays, and another old orphan pack goes", async (t) => {
  const world = await World.open(CLEANING);
  t.after(() => world.close());
  await world.releases.put(`oci/ClaudeCode/${CLAUDE_CODE_VERSION}/amd64/${"e".repeat(64)}`, oci("a", "f"));
  await world.releases.put(`oci/base/amd64/${"5".repeat(64)}`, oci("a", "9"));
  const host = await world.hostOnline("host-1");
  const reused = sha256("reused");
  const orphan = `${TENANT_ID}/packs/${sha256("orphan")}`;
  await world.store.put(`${TENANT_ID}/packs/${reused}`, "pack");
  await world.store.put(orphan, "pack");
  await world.tick(1000);
  const passStart = Date.now();
  await world.tick(1000);

  const session = await world.startSession({ prompt: "build on the old pack", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  const request = snapshotAsked(host, session.sessionId);
  const manifest = JSON.stringify({ entries: [] });
  const rootDigest = createHash("sha256").update(manifest).digest("hex");
  const root = { digest: rootDigest, packDigest: rootDigest, offset: 0, length: Buffer.byteLength(manifest) };
  await world.store.put(`${TENANT_ID}/packs/${rootDigest}`, manifest);
  await world.store.put(request.storageKey, JSON.stringify({ manifest: [root] }));
  await host.says({
    type: "SnapshotPacks",
    snapshotId: request.snapshotId,
    part: 1,
    packs: [],
    chunks: [],
    reusedPackDigests: [reused, rootDigest],
  });
  await host.says({ type: "SnapshotDone", snapshotId: request.snapshotId, uploadedBytes: 0, chunkCount: 1 });

  await world.noticesRelease(passStart);

  assert.notEqual(await world.store.head(`${TENANT_ID}/packs/${reused}`), null, "the reused old pack stays");
  assert.equal(await world.store.head(orphan), null, "the unreferenced old pack goes");
});
