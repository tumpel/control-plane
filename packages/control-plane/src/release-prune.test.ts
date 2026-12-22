import assert from "node:assert/strict";
import { test } from "node:test";
import { ChannelProtocol } from "@tumpel/schemas";
import { baseHoldKey, type PrunedBucket, pruneReleases } from "./release-prune.ts";
import type { ReleaseManifest } from "./releases.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 10 * DAY_MS;

const base = (digit: string) => ({
  architecture: "Amd64" as const,
  imageDigest: digit.repeat(64),
  kernelDigest: "k".repeat(64),
  manifestDigest: `${digit}m`.repeat(32),
});

const CURRENT: ReleaseManifest = {
  releaseVersion: "0.3.0",
  commit: "e".repeat(40),
  channelProtocolVersion: ChannelProtocol.Version,
  supervisors: [],
  clis: [],
  images: [],
  harnessLayers: [],
  bases: [base("3")],
};

const bucketOf = (objects: Record<string, { body: string; uploaded: number }>) => {
  const deleted: string[] = [];
  const bucket: PrunedBucket = {
    get: async (key) => {
      const object = objects[key];
      return object === undefined ? null : { text: async () => object.body };
    },
    put: async () => undefined,
    list: async ({ prefix }) => ({
      objects: Object.entries(objects)
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, { uploaded }]) => ({ key, uploaded: new Date(uploaded) })),
      truncated: false,
    }),
    delete: async (keys) => {
      deleted.push(...keys);
    },
  };
  return { bucket, deleted };
};

test("a prune keeps a held base past its grace and deletes an unheld one", async () => {
  const held = base("1");
  const unheld = base("2");
  const { bucket, deleted } = bucketOf({
    [`images/base/amd64/${held.imageDigest}`]: { body: "", uploaded: NOW - 3 * DAY_MS },
    [`images/base/amd64/${unheld.imageDigest}`]: { body: "", uploaded: NOW - 3 * DAY_MS },
    [baseHoldKey(held.imageDigest, "tenant-1")]: { body: JSON.stringify(held), uploaded: NOW - 3 * DAY_MS },
  });
  assert.deepEqual(await pruneReleases(bucket, CURRENT, NOW), [`images/base/amd64/${unheld.imageDigest}`]);
  assert.deepEqual(deleted, [`images/base/amd64/${unheld.imageDigest}`]);
});
