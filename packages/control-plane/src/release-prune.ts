import { ImageReleaseSchema, ReleaseHarnessLayerSchema } from "@tumpel/schemas";
import { z } from "zod";
import { tenants } from "./db/central-schema.ts";
import { centralDb } from "./db/client.ts";
import type { Env } from "./index.ts";
import {
  basePrefix,
  imageKey,
  imagePrefix,
  kernelKey,
  layerPrefix,
  manifestKey,
  parseRelease,
  type ReleaseBaseImage,
  type ReleaseHarnessLayer,
  type ReleaseImage,
  readPublishedRelease,
} from "./releases.ts";

export const ARTIFACT_GRACE_MS = 24 * 60 * 60 * 1000;

const RELEASE_HISTORY_PREFIX = "releases/";
const IMAGE_RELEASE_KEY = "images.json";
const ARTIFACT_PREFIXES = ["images/", "kernels/", "layers/", "oci/"];
const ROLLBACK_READ_PREFIX = "oci/base/";
const DELETE_BATCH = 1000;

const OciManifestSchema = z.object({
  config: z.object({ digest: z.string() }),
  layers: z.array(z.object({ digest: z.string() })),
});

type Listed = { key: string; uploaded: Date };

export interface PrunedBucket {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string): Promise<unknown>;
  list(options: {
    prefix: string;
    cursor?: string;
  }): Promise<{ objects: Listed[]; truncated: boolean; cursor?: string }>;
  delete(keys: string[]): Promise<void>;
}

type Released = { images: ReleaseImage[]; bases: ReleaseBaseImage[]; harnessLayers: ReleaseHarnessLayer[] };

const listAll = async (bucket: PrunedBucket, prefix: string): Promise<Listed[]> => {
  const objects: Listed[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list(cursor === undefined ? { prefix } : { prefix, cursor });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return objects;
};

const textOf = async (bucket: PrunedBucket, key: string): Promise<string> => {
  const object = await bucket.get(key);
  if (object === null) throw new Error(`the release bucket holds no ${key}; publish the release again`);
  return object.text();
};

const ociKeys = async (bucket: PrunedBucket, key: string): Promise<string[]> => {
  const prefix = key.slice(0, key.lastIndexOf("/"));
  const manifest = OciManifestSchema.parse(JSON.parse(await textOf(bucket, key)));
  const blob = (digest: string): string => `${prefix}/${digest.replace(/^sha256:/, "")}`;
  return [key, blob(manifest.config.digest), ...manifest.layers.map((layer) => blob(layer.digest))];
};

const bootKeys = (released: Released): string[] => [
  ...released.images.flatMap((image) => [imageKey(image), manifestKey(image), kernelKey(image)]),
  ...released.bases.flatMap((base) => [
    `${basePrefix(base)}/${base.imageDigest}`,
    `${basePrefix(base)}/${base.manifestDigest}`,
    kernelKey(base),
  ]),
  ...released.harnessLayers.flatMap((layer) => [
    `${layerPrefix(layer)}/${layer.layerDigest}`,
    `${layerPrefix(layer)}/${layer.manifestDigest}`,
  ]),
];

const releasedKeys = async (bucket: PrunedBucket, released: Released): Promise<string[]> => {
  const oci = new Set(
    released.images.map(
      (image) => `oci/${image.harness}/${image.harnessVersion}/${image.architecture.toLowerCase()}/${image.ociDigest}`,
    ),
  );
  const keys = await Promise.all([...oci].map((key) => ociKeys(bucket, key)));
  return [
    ...bootKeys(released),
    ...released.images.map((image) => `${imagePrefix(image)}/rootfs/${image.rootfsDigest}`),
    ...keys.flat(),
  ];
};

export const recordRelease = async (bucket: PrunedBucket, version: string, stored: string): Promise<void> => {
  await bucket.put(`${RELEASE_HISTORY_PREFIX}${version}.json`, stored);
};

type LocalSessions = { tenantId: string; digests: () => Promise<string[]> };

export const pruneReleaseArtifacts = async (env: Env, now: number, local?: LocalSessions): Promise<void> => {
  await pruneReleases(
    env.RELEASES,
    async () => {
      const rows = await centralDb(env.DB).select({ tenantId: tenants.tenantId }).from(tenants).all();
      const digests = await Promise.all(
        rows.map(({ tenantId }) =>
          tenantId === local?.tenantId ? local.digests() : env.TENANT.getByName(tenantId).releaseImageDigests(),
        ),
      );
      return new Set(digests.flat());
    },
    now,
  );
};

export const pruneReleases = async (
  bucket: PrunedBucket,
  sessionDigests: () => Promise<ReadonlySet<string>>,
  now: number,
): Promise<string[]> => {
  const artifacts = (await Promise.all(ARTIFACT_PREFIXES.map((prefix) => listAll(bucket, prefix))))
    .flat()
    .filter((object) => !object.key.startsWith(ROLLBACK_READ_PREFIX));
  const expired = artifacts.filter((object) => now - object.uploaded.getTime() > ARTIFACT_GRACE_MS);
  if (expired.length === 0) return [];

  const current = await readPublishedRelease(bucket);
  if (current.kind === "Unpublished") return [];
  if (current.kind === "Unreadable") throw new Error(`${current.detail}; publish the release again`);
  const [staged, inUse] = await Promise.all([bucket.get(IMAGE_RELEASE_KEY), sessionDigests()]);
  const released: Released = { ...current.manifest };
  if (staged !== null) {
    const { images, bases } = ImageReleaseSchema.parse(JSON.parse(await staged.text()));
    released.images = [...released.images, ...images];
    released.bases = [...released.bases, ...bases];
  }
  const kept = new Set(await releasedKeys(bucket, released));
  if (inUse.size > 0) {
    for (const { key } of await listAll(bucket, RELEASE_HISTORY_PREFIX)) {
      const historical = parseRelease(await textOf(bucket, key));
      if (!historical.ok) throw new Error(`${key}: ${historical.detail}`);
      const { images, bases, harnessLayers } = historical.manifest;
      for (const artifact of bootKeys({
        images: images.filter((image) => inUse.has(image.imageDigest)),
        bases: bases.filter((base) => inUse.has(base.imageDigest)),
        harnessLayers: harnessLayers.filter((layer) => inUse.has(layer.layerDigest)),
      }))
        kept.add(artifact);
    }
  }

  for (const recipe of artifacts.filter((object) => object.key.includes("/recipes/"))) {
    const object = await bucket.get(recipe.key);
    if (object === null) continue;
    const layer = ReleaseHarnessLayerSchema.parse(JSON.parse(await object.text()));
    const prefix = layerPrefix(layer);
    if (!kept.has(`${prefix}/${layer.layerDigest}`) && !inUse.has(layer.layerDigest)) continue;
    kept.add(recipe.key);
    kept.add(`${prefix}/${layer.manifestDigest}`);
  }
  const dead = expired
    .filter(({ key }) => {
      if (kept.has(key)) return false;
      const parts = key.split("/");
      const [prefix, harness] = parts;
      const imageOrLayer =
        (prefix === "images" && parts.length === (harness === "base" ? 4 : 5)) ||
        (prefix === "layers" && parts.length === 5);
      return !imageOrLayer || !inUse.has(parts.at(-1) ?? "");
    })
    .map(({ key }) => key);
  for (let start = 0; start < dead.length; start += DELETE_BATCH) {
    await bucket.delete(dead.slice(start, start + DELETE_BATCH));
  }
  return dead;
};
