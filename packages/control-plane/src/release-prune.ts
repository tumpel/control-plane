import {
  ImageReleaseSchema,
  ReleaseBaseImageSchema,
  ReleaseHarnessLayerSchema,
  ReleaseManifestSchema,
} from "@tumpel/schemas";
import { z } from "zod";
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
  type ReleaseManifest,
} from "./releases.ts";

export const ARTIFACT_GRACE_MS = 24 * 60 * 60 * 1000;

const RELEASE_HISTORY_PREFIX = "releases/";
const IMAGE_RELEASE_KEY = "images.json";
const LAYER_LIST_PREFIX = "layer-lists/";
export const BASE_HOLD_PREFIX = "base-holds/";

export const baseHoldKey = (imageDigest: string, tenantId: string): string =>
  `${BASE_HOLD_PREFIX}${imageDigest}/${tenantId}`;
const ARTIFACT_PREFIXES = ["images/", "kernels/", "layers/", "oci/"];
const DELETE_BATCH = 1000;

const CommitLayersSchema = ReleaseManifestSchema.pick({ commit: true, harnessLayers: true });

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

const releasedKeys = async (bucket: PrunedBucket, releases: Released[]): Promise<string[]> => {
  const images = releases.flatMap((release) => release.images);
  const oci = new Set(
    images.map(
      (image) => `oci/${image.harness}/${image.harnessVersion}/${image.architecture.toLowerCase()}/${image.ociDigest}`,
    ),
  );
  const keys = await Promise.all([...oci].map((key) => ociKeys(bucket, key)));
  return [
    ...images.flatMap((image) => [
      imageKey(image),
      manifestKey(image),
      kernelKey(image),
      `${imagePrefix(image)}/rootfs/${image.rootfsDigest}`,
    ]),
    ...releases.flatMap((release) =>
      release.bases.flatMap((base) => [
        `${basePrefix(base)}/${base.imageDigest}`,
        `${basePrefix(base)}/${base.manifestDigest}`,
        kernelKey(base),
      ]),
    ),
    ...releases.flatMap((release) =>
      release.harnessLayers.flatMap((layer) => [
        `${layerPrefix(layer)}/${layer.layerDigest}`,
        `${layerPrefix(layer)}/${layer.manifestDigest}`,
      ]),
    ),
    ...keys.flat(),
  ];
};

export const recordRelease = async (bucket: PrunedBucket, version: string, stored: string): Promise<void> => {
  await bucket.put(`${RELEASE_HISTORY_PREFIX}${version}.json`, stored);
};

export const pruneReleases = async (bucket: PrunedBucket, current: ReleaseManifest, now: number): Promise<string[]> => {
  const artifacts = (await Promise.all(ARTIFACT_PREFIXES.map((prefix) => listAll(bucket, prefix)))).flat();
  const expired = artifacts.filter((object) => now - object.uploaded.getTime() > ARTIFACT_GRACE_MS);
  if (expired.length === 0) return [];

  const releases: Released[] = [current];
  const [staged, history, lists, holds] = await Promise.all([
    bucket.get(IMAGE_RELEASE_KEY),
    listAll(bucket, RELEASE_HISTORY_PREFIX),
    listAll(bucket, LAYER_LIST_PREFIX),
    listAll(bucket, BASE_HOLD_PREFIX),
  ]);
  if (staged !== null) {
    const { images, bases } = ImageReleaseSchema.parse(JSON.parse(await staged.text()));
    releases.push({ images, bases, harnessLayers: [] });
  }
  const currentKey = `${RELEASE_HISTORY_PREFIX}${current.releaseVersion}.json`;
  history.sort((a, b) => b.uploaded.getTime() - a.uploaded.getTime());
  for (const [index, { key }] of history.entries()) {
    const successor = history[index - 1];
    if (successor !== undefined && now - successor.uploaded.getTime() >= ARTIFACT_GRACE_MS) break;
    if (key === currentKey) continue;
    const historical = parseRelease(await textOf(bucket, key));
    if (!historical.ok) throw new Error(`${key}: ${historical.detail}`);
    releases.push(historical.manifest);
  }
  for (const { key } of lists) {
    const { harnessLayers } = CommitLayersSchema.parse(JSON.parse(await textOf(bucket, key)));
    releases.push({ images: [], bases: [], harnessLayers });
  }

  const held = await Promise.all(
    holds.map(async ({ key }) => ReleaseBaseImageSchema.parse(JSON.parse(await textOf(bucket, key)))),
  );
  releases.push({ images: [], bases: held, harnessLayers: [] });

  const kept = new Set(await releasedKeys(bucket, releases));
  for (const recipe of artifacts.filter((object) => object.key.includes("/recipes/"))) {
    const layer = ReleaseHarnessLayerSchema.parse(JSON.parse(await textOf(bucket, recipe.key)));
    if (kept.has(`${layerPrefix(layer)}/${layer.layerDigest}`)) kept.add(recipe.key);
  }
  const dead = expired.filter(({ key }) => !kept.has(key)).map(({ key }) => key);
  for (let start = 0; start < dead.length; start += DELETE_BATCH) {
    await bucket.delete(dead.slice(start, start + DELETE_BATCH));
  }
  return dead;
};
