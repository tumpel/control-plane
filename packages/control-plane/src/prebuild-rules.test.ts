import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bootChoice,
  checkoutLayer,
  droppedBases,
  failedRun,
  keyReadBuilds,
  pushWritesRead,
  rebuildDelayMs,
  releaseWritesRead,
  restoresActive,
  startRefusal,
} from "./prebuild-rules.ts";

const key = { inputDigest: "a".repeat(64), guestImageDigest: "b".repeat(64) };
const changed = { inputDigest: "c".repeat(64), guestImageDigest: "b".repeat(64) };
const merge = { kind: "Merge", deliveryId: "delivery-1" } as const;

test("a merge with unchanged key files starts no build", () => {
  assert.equal(keyReadBuilds(merge, key, key, null), false);
});

test("a merge that matches the failed key starts no build", () => {
  assert.equal(keyReadBuilds(merge, key, null, key), false);
});

test("a merge with a new key builds", () => {
  assert.equal(keyReadBuilds(merge, changed, key, key), true);
});

test("onboarding and activate reads build on an unchanged key", () => {
  assert.equal(keyReadBuilds({ kind: "Onboarding", principalId: "p" }, key, key, key), true);
  assert.equal(keyReadBuilds({ kind: "Person", principalId: "p" }, key, key, key), true);
});

test("a release builds unless the newest prebuild has its key", () => {
  const release = { kind: "BaseImageRelease", releaseVersion: "1.0.0" } as const;
  const newBase = { ...key, guestImageDigest: "d".repeat(64) };
  assert.equal(keyReadBuilds(release, key, key, null), false);
  assert.equal(keyReadBuilds(release, newBase, key, null), true);
  assert.equal(keyReadBuilds(release, changed, key, null), true);
  assert.equal(keyReadBuilds(release, key, null, key), true);
});

test("a push writes a read only with automatic builds on and the status not Inactive or Failed", () => {
  const on = { automaticBuilds: true, rebuildOnBaseImageChange: false };
  assert.equal(pushWritesRead({ ...on, state: "Active" }), true);
  assert.equal(pushWritesRead({ ...on, state: "Pending" }), true);
  assert.equal(pushWritesRead({ ...on, state: "Failing" }), true);
  assert.equal(pushWritesRead({ ...on, state: "Inactive" }), false);
  assert.equal(pushWritesRead({ ...on, state: "Failed" }), false);
  assert.equal(pushWritesRead({ ...on, automaticBuilds: false, state: "Active" }), false);
});

test("a release rebuilds only with the setting on in Active, Pending or Failing", () => {
  const on = { automaticBuilds: false, rebuildOnBaseImageChange: true };
  assert.equal(releaseWritesRead({ ...on, state: "Active" }), true);
  assert.equal(releaseWritesRead({ ...on, state: "Pending" }), true);
  assert.equal(releaseWritesRead({ ...on, state: "Failing" }), true);
  assert.equal(releaseWritesRead({ ...on, state: "Inactive" }), false);
  assert.equal(releaseWritesRead({ ...on, state: "Failed" }), false);
  assert.equal(releaseWritesRead({ ...on, rebuildOnBaseImageChange: false, state: "Active" }), false);
});

test("failures reach Failed at a tenant limit of 2", () => {
  assert.deepEqual(failedRun(0, 2), { state: "Failing", run: 1 });
  assert.deepEqual(failedRun(1, 2), { state: "Failed", run: 2 });
});

test("a kept window of 2 over three releases drops the oldest base", () => {
  const bases = [
    { imageDigest: "one", releasedAt: 1 },
    { imageDigest: "three", releasedAt: 3 },
    { imageDigest: "two", releasedAt: 2 },
  ];
  assert.deepEqual(droppedBases(bases, 2), [{ imageDigest: "one", releasedAt: 1 }]);
});

test("a new start is refused under Failing and Failed unless it asks for no prebuild", () => {
  assert.deepEqual(startRefusal("Failing", false), { kind: "PrebuildFailing" });
  assert.deepEqual(startRefusal("Failed", false), { kind: "PrebuildFailed" });
  assert.equal(startRefusal("Failing", true), null);
  assert.equal(startRefusal("Failed", true), null);
  assert.equal(startRefusal("Active", false), null);
  assert.equal(startRefusal(null, false), null);
});

const active = {
  optedOut: false,
  buildsPrebuild: false,
  state: "Active",
  newest: { baseKept: true },
  hostArchitecture: "Amd64",
  hostTakesLayers: true,
} as const;

test("an Active configuration with a kept prebuild boots its layer", () => {
  assert.deepEqual(bootChoice(active), { kind: "Layer" });
});

test("a session started without a prebuild boots plain in every status", () => {
  for (const state of ["Active", "Failing", "Failed"] as const) {
    assert.deepEqual(bootChoice({ ...active, optedOut: true, state }), {
      kind: "Plain",
      reason: "NoPrebuildRequested",
    });
  }
});

test("a fresh box under Failing boots plain and reads Failing", () => {
  assert.deepEqual(bootChoice({ ...active, state: "Failing" }), { kind: "Plain", reason: "Failing" });
});

test("a dropped base fails the boot", () => {
  assert.deepEqual(bootChoice({ ...active, newest: { baseKept: false } }), { kind: "BaseImageGone" });
});

test("a host below the layer protocols boots plain and reads HostOutdated", () => {
  assert.deepEqual(bootChoice({ ...active, hostTakesLayers: false }), { kind: "Plain", reason: "HostOutdated" });
});

test("a checkout on the prebuild's key reads Hit, and one with changed key files reads Miss with its digest", () => {
  const booted = { prebuildId: "prebuild-1", layerDigest: "e".repeat(64), keyInputDigest: key.inputDigest };
  assert.deepEqual(checkoutLayer(booted, key.inputDigest), {
    layer: "Hit",
    prebuildId: "prebuild-1",
    layerDigest: "e".repeat(64),
  });
  assert.deepEqual(checkoutLayer(booted, changed.inputDigest), {
    layer: "Miss",
    prebuildId: "prebuild-1",
    layerDigest: "e".repeat(64),
    inputDigest: changed.inputDigest,
  });
});

test("restored key files leave Failing only when the newest prebuild sits on the current base", () => {
  assert.equal(restoresActive("Failing", key, key), true);
  assert.equal(restoresActive("Failing", key, { ...key, guestImageDigest: "d".repeat(64) }), false);
  assert.equal(restoresActive("Failing", changed, key), false);
  assert.equal(restoresActive("Active", key, key), false);
  assert.equal(restoresActive("Failing", key, null), false);
});

test("each fault of the host doubles the wait for the next build, and the eleventh in a row stops them", () => {
  assert.deepEqual(
    [1, 2, 10, 11].map((faults) => rebuildDelayMs(faults)),
    [60_000, 120_000, 30_720_000, null],
  );
});
