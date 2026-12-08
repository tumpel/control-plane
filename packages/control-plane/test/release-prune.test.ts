import assert from "node:assert/strict";
import { test } from "node:test";
import { ARTIFACT_GRACE_MS, pruneReleases } from "../src/release-prune.ts";
import type { ReleaseManifest } from "../src/releases.ts";
import { sessionImageDigests } from "../src/session-images.ts";
import { CLAUDE_CODE_AMD64_RELEASE } from "./release-fixture.ts";
import { R2Bucket, Storage } from "./scenarios/harness/runtime.ts";

const oci = (config: string, layer: string): string =>
  JSON.stringify({ config: { digest: `sha256:${config}` }, layers: [{ digest: `sha256:${layer}` }] });

test("pruning keeps artifacts for Stopped sessions and deletes them once only Archived sessions reference them", async () => {
  const bucket = new R2Bucket();
  const current = CLAUDE_CODE_AMD64_RELEASE;
  const [image] = current.images;
  const [layer] = current.harnessLayers;
  const [base] = current.bases;
  assert.ok(image && layer && base);
  const old: ReleaseManifest = {
    ...current,
    releaseVersion: "0.1.0",
    images: [{ ...image, imageDigest: "7".repeat(64), ociDigest: "0".repeat(64) }],
    harnessLayers: [{ ...layer, layerDigest: "8".repeat(64) }],
    bases: [{ ...base, imageDigest: "0".repeat(64), kernelDigest: "5".repeat(64) }],
  };
  const storage = new Storage();
  storage.sql.exec(`
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE turns (turn_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE turn_folds (turn_id TEXT PRIMARY KEY);
    CREATE TABLE turn_full_images (turn_id TEXT PRIMARY KEY, guest_image_digest TEXT NOT NULL);
    CREATE TABLE turn_layered_images (turn_id TEXT PRIMARY KEY, base_image_digest TEXT NOT NULL, harness_layer_digest TEXT NOT NULL);
    INSERT INTO sessions VALUES ('layered', 'Stopped'), ('full', 'Stopped');
    INSERT INTO turns VALUES ('older', 'layered', 1), ('layered', 'layered', 2), ('folded', 'layered', 3), ('full', 'full', 1);
    INSERT INTO turn_folds VALUES ('folded');
  `);
  storage.sql.exec(
    "INSERT INTO turn_full_images VALUES ('full', ?), ('older', ?), ('folded', ?)",
    "7".repeat(64),
    "a".repeat(64),
    "a".repeat(64),
  );
  storage.sql.exec("INSERT INTO turn_layered_images VALUES ('layered', ?, ?)", "0".repeat(64), "8".repeat(64));
  const inUse = async (): Promise<ReadonlySet<string>> =>
    new Set(sessionImageDigests(storage as unknown as Parameters<typeof sessionImageDigests>[0]));
  const imageDir = `images/ClaudeCode/${image.harnessVersion}/amd64`;
  const ociDir = `oci/ClaudeCode/${image.harnessVersion}/amd64`;
  const layerDir = `layers/ClaudeCode/${image.harnessVersion}/amd64`;
  const objects: Record<string, string> = {
    [`${imageDir}/${"b".repeat(64)}`]: "image",
    [`${imageDir}/${"7".repeat(64)}`]: "old image",
    [`${imageDir}/${"a".repeat(64)}`]: "older turn image",
    [`${ociDir}/${"e".repeat(64)}`]: oci("a".repeat(64), "f".repeat(64)),
    [`${ociDir}/${"a".repeat(64)}`]: "config",
    [`${ociDir}/${"f".repeat(64)}`]: "blob",
    [`${ociDir}/${"0".repeat(64)}`]: oci("a".repeat(64), "6".repeat(64)),
    [`${ociDir}/${"6".repeat(64)}`]: "old blob",
    [`images/base/amd64/${"3".repeat(64)}`]: "base",
    [`images/base/amd64/${"0".repeat(64)}`]: "old base",
    [`images/base/amd64/${"a".repeat(64)}`]: "staged base",
    [`kernels/amd64/${"5".repeat(64)}`]: "old kernel",
    [`images/base/amd64/rootfs/${"6".repeat(64)}`]: "base rootfs tar",
    [`oci/base/amd64/${"5".repeat(64)}`]: oci("a".repeat(64), "9".repeat(64)),
    [`oci/base/amd64/${"9".repeat(64)}`]: "base blob",
    [`${layerDir}/${"1".repeat(64)}`]: "layer",
    [`${layerDir}/${"8".repeat(64)}`]: "old layer",
    [`${layerDir}/recipes/r1`]: JSON.stringify(layer),
    [`${layerDir}/recipes/r8`]: JSON.stringify({ ...layer, layerDigest: "8".repeat(64) }),
  };
  for (const [key, value] of Object.entries(objects)) await bucket.put(key, value);
  await bucket.put("releases/0.1.0.json", JSON.stringify(old));
  await bucket.put("current.json", JSON.stringify(current));
  await bucket.put(
    "images.json",
    JSON.stringify({
      imageReleaseVersion: "images-v0.3.0",
      commit: current.commit,
      guestProtocolVersion: 11,
      baseLayoutVersion: 1,
      images: [],
      bases: [{ ...base, imageDigest: "a".repeat(64) }],
    }),
  );

  const late = Date.now() + 2 * ARTIFACT_GRACE_MS;
  assert.deepEqual(await pruneReleases(bucket, inUse, Date.now()), []);
  const whileStopped = await pruneReleases(bucket, inUse, late);
  assert.deepEqual(
    whileStopped.sort(),
    [
      `${imageDir}/${"a".repeat(64)}`,
      `images/base/amd64/rootfs/${"6".repeat(64)}`,
      `${ociDir}/${"0".repeat(64)}`,
      `${ociDir}/${"6".repeat(64)}`,
    ].sort(),
  );
  assert.notEqual(await bucket.get(`${imageDir}/${"7".repeat(64)}`), null);
  assert.notEqual(await bucket.get(`kernels/amd64/${"5".repeat(64)}`), null);
  assert.notEqual(await bucket.get(`${layerDir}/${"8".repeat(64)}`), null);

  storage.sql.exec("UPDATE sessions SET state = 'Archived'");
  const dead = await pruneReleases(bucket, inUse, late);
  assert.deepEqual(dead.sort(), [
    `${imageDir}/${"7".repeat(64)}`,
    `images/base/amd64/${"0".repeat(64)}`,
    `kernels/amd64/${"5".repeat(64)}`,
    `${layerDir}/${"8".repeat(64)}`,
    `${layerDir}/recipes/r8`,
  ]);
  assert.equal(await bucket.get(`${imageDir}/${"7".repeat(64)}`), null);
  assert.notEqual(await bucket.get(`${ociDir}/${"f".repeat(64)}`), null);
  assert.notEqual(await bucket.get(`images/base/amd64/${"3".repeat(64)}`), null);
  assert.notEqual(await bucket.get(`images/base/amd64/${"a".repeat(64)}`), null);
  assert.notEqual(await bucket.get(`oci/base/amd64/${"5".repeat(64)}`), null);
  assert.notEqual(await bucket.get(`oci/base/amd64/${"9".repeat(64)}`), null);
});
