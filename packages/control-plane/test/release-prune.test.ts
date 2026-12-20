import assert from "node:assert/strict";
import { test } from "node:test";
import { ARTIFACT_GRACE_MS, pruneReleases, recordRelease } from "../src/release-prune.ts";
import { type ReleaseManifest, rootfsKey } from "../src/releases.ts";
import { CLAUDE_CODE_AMD64_RELEASE } from "./release-fixture.ts";
import { R2Bucket } from "./scenarios/harness/runtime.ts";

const oci = (config: string, layer: string): string =>
  JSON.stringify({ config: { digest: `sha256:${config}` }, layers: [{ digest: `sha256:${layer}` }] });

test("pruning keeps artifacts until 24 hours after their release is replaced", async (t) => {
  const hour = 60 * 60 * 1000;
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-01T00:00:00Z") });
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
  const recent: ReleaseManifest = {
    ...current,
    releaseVersion: "0.1.1",
    images: [{ ...image, imageDigest: "a".repeat(64), ociDigest: "2".repeat(64) }],
  };
  const imageDir = `images/ClaudeCode/${image.harnessVersion}/amd64`;
  const ociDir = `oci/ClaudeCode/${image.harnessVersion}/amd64`;
  const layerDir = `layers/ClaudeCode/${image.harnessVersion}/amd64`;
  const recentImage = `${imageDir}/${"a".repeat(64)}`;
  const recentBlob = `${ociDir}/${"3".repeat(64)}`;
  const oldImage = `${imageDir}/${"7".repeat(64)}`;
  const objects: Record<string, string> = {
    [`${imageDir}/${image.imageDigest}`]: "image",
    [oldImage]: "old image",
    [recentImage]: "recent release image",
    [`${ociDir}/${image.ociDigest}`]: oci("a".repeat(64), "f".repeat(64)),
    [`${ociDir}/${"a".repeat(64)}`]: "config",
    [`${ociDir}/${"f".repeat(64)}`]: "blob",
    [`${ociDir}/${"0".repeat(64)}`]: oci("a".repeat(64), "6".repeat(64)),
    [`${ociDir}/${"6".repeat(64)}`]: "old blob",
    [`${ociDir}/${"2".repeat(64)}`]: oci("a".repeat(64), "3".repeat(64)),
    [recentBlob]: "recent release blob",
    [`images/base/amd64/${base.imageDigest}`]: "base",
    [`images/base/amd64/${"0".repeat(64)}`]: "old base",
    [`images/base/amd64/${"a".repeat(64)}`]: "staged base",
    [`kernels/amd64/${"5".repeat(64)}`]: "old kernel",
    [`images/base/amd64/rootfs/${"6".repeat(64)}`]: "base rootfs tar",
    [`oci/base/amd64/${"5".repeat(64)}`]: oci("a".repeat(64), "9".repeat(64)),
    [`oci/base/amd64/${"9".repeat(64)}`]: "base blob",
    [`${layerDir}/${layer.layerDigest}`]: "layer",
    [`${layerDir}/${"8".repeat(64)}`]: "old layer",
    [`${layerDir}/recipes/r1`]: JSON.stringify(layer),
    [`${layerDir}/recipes/r8`]: JSON.stringify({ ...layer, layerDigest: "8".repeat(64) }),
  };
  for (const [key, value] of Object.entries(objects)) await bucket.put(key, value);
  await recordRelease(bucket, old.releaseVersion, JSON.stringify(old));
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

  assert.deepEqual(await pruneReleases(bucket, current, Date.now()), []);
  t.mock.timers.tick(hour);
  await recordRelease(bucket, recent.releaseVersion, JSON.stringify(recent));
  t.mock.timers.tick(ARTIFACT_GRACE_MS + hour);
  await recordRelease(bucket, current.releaseVersion, JSON.stringify(current));
  const young = `${imageDir}/${"1".repeat(64)}`;
  await bucket.put(young, "unreferenced upload inside the artifact grace");

  const dead = await pruneReleases(bucket, current, Date.now());
  assert.deepEqual(dead.sort(), [
    oldImage,
    `images/base/amd64/${"0".repeat(64)}`,
    `images/base/amd64/rootfs/${"6".repeat(64)}`,
    `kernels/amd64/${"5".repeat(64)}`,
    `${layerDir}/${"8".repeat(64)}`,
    `${layerDir}/recipes/r8`,
    `${ociDir}/${"0".repeat(64)}`,
    `${ociDir}/${"6".repeat(64)}`,
    `oci/base/amd64/${"5".repeat(64)}`,
    `oci/base/amd64/${"9".repeat(64)}`,
  ]);
  assert.equal(await bucket.get(oldImage), null);
  assert.notEqual(await bucket.get(recentImage), null);
  assert.notEqual(await bucket.get(recentBlob), null);
  assert.notEqual(await bucket.get(young), null);
  assert.notEqual(await bucket.get(`${ociDir}/${"f".repeat(64)}`), null);
  assert.notEqual(await bucket.get(`images/base/amd64/${base.imageDigest}`), null);
  assert.notEqual(await bucket.get(`images/base/amd64/${"a".repeat(64)}`), null);
  assert.notEqual(await bucket.get("images.json"), null);
  assert.equal(await bucket.get(`oci/base/amd64/${"9".repeat(64)}`), null);
});

test("three releases keep their artifacts when a three-day-old release is replaced twice within seconds", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-01T00:00:00Z") });
  const bucket = new R2Bucket();
  const current: ReleaseManifest = { ...CLAUDE_CODE_AMD64_RELEASE, images: [] };
  const [base] = current.bases;
  assert.ok(base);
  const firstBase = { ...base, imageDigest: "7".repeat(64) };
  const secondBase = { ...base, imageDigest: "8".repeat(64) };
  const first = { ...current, releaseVersion: "0.1.9", bases: [firstBase] };
  const second = { ...current, releaseVersion: "0.1.0", bases: [secondBase] };

  await bucket.put(rootfsKey(firstBase), "first base");
  await bucket.put(rootfsKey(secondBase), "second base");
  await recordRelease(bucket, first.releaseVersion, JSON.stringify(first));
  t.mock.timers.tick(3 * ARTIFACT_GRACE_MS);
  await recordRelease(bucket, second.releaseVersion, JSON.stringify(second));
  assert.deepEqual(await pruneReleases(bucket, second, Date.now()), []);

  await bucket.put(rootfsKey(base), "third base");
  t.mock.timers.tick(2_000);
  await recordRelease(bucket, current.releaseVersion, JSON.stringify(current));

  assert.deepEqual(await pruneReleases(bucket, current, Date.now()), []);
  assert.notEqual(await bucket.get(rootfsKey(firstBase)), null);
  assert.notEqual(await bucket.get(rootfsKey(secondBase)), null);
  assert.notEqual(await bucket.get(rootfsKey(base)), null);
});

test("pruning keeps layers named by a commit list built after the current release, however old", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-01T00:00:00Z") });
  const bucket = new R2Bucket();
  const current: ReleaseManifest = { ...CLAUDE_CODE_AMD64_RELEASE, images: [], bases: [] };
  const [layer] = current.harnessLayers;
  assert.ok(layer);
  const layerDir = `layers/ClaudeCode/${layer.harnessVersion}/amd64`;
  const stale = { ...layer, layerDigest: "7".repeat(64), manifestDigest: "6".repeat(64) };
  const pending = { ...layer, layerDigest: "8".repeat(64), manifestDigest: "9".repeat(64) };
  const list = (commit: string, harnessLayer: typeof layer): string =>
    JSON.stringify({ commit, harnessLayers: [harnessLayer] });

  await bucket.put(`${layerDir}/${stale.layerDigest}`, "stale layer");
  await bucket.put(`${layerDir}/${pending.layerDigest}`, "pending layer");
  await bucket.put(`${layerDir}/${pending.manifestDigest}`, "pending manifest");
  await bucket.put(`layer-lists/${"a".repeat(40)}.json`, list("a".repeat(40), stale));
  t.mock.timers.tick(1_000);
  await bucket.put(`layer-lists/${current.commit}.json`, list(current.commit, layer));
  t.mock.timers.tick(1_000);
  await bucket.put(`layer-lists/${"b".repeat(40)}.json`, list("b".repeat(40), pending));
  t.mock.timers.tick(3 * ARTIFACT_GRACE_MS);
  await recordRelease(bucket, current.releaseVersion, JSON.stringify(current));

  assert.deepEqual(await pruneReleases(bucket, current, Date.now()), [`${layerDir}/${stale.layerDigest}`]);
  assert.notEqual(await bucket.get(`${layerDir}/${pending.layerDigest}`), null);
  assert.notEqual(await bucket.get(`${layerDir}/${pending.manifestDigest}`), null);
});
