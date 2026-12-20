#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { basename, dirname, join } from "node:path";
import {
  BaseImageManifestSchema,
  BaseLayout,
  GuestProtocol,
  HarnessLayerManifestSchema,
  ImageReleaseSchema,
  ReleaseHarnessLayerSchema,
  ReleaseManifestSchema,
} from "@tumpel/schemas";
import { CHECKSUM_HEADER, checksumOf, presignUrl } from "../packages/control-plane/src/presign.ts";
import { LAYER_ARCHITECTURES, layerHarnesses, layerPrefix, layerRecipe, recipeKey } from "./harness-recipes.mjs";
import { disabledReason, RELEASE_ARCHITECTURES } from "./release-architectures.mjs";

const ENABLED = new Set(RELEASE_ARCHITECTURES.map((arch) => LAYER_ARCHITECTURES[arch]));
const IMAGE_RELEASE = "images.json";
const IMAGE_RELEASE_TAG = /^images-v\d+\.\d+\.\d+$/;
const REQUEST_SECONDS = 900;
const SIGNED_SECONDS = 3600;

const BaseFragmentSchema = ImageReleaseSchema.pick({ bases: true });
const LayerFragmentSchema = ReleaseManifestSchema.pick({ harnessLayers: true });
const CommitLayersSchema = ReleaseManifestSchema.pick({ commit: true, harnessLayers: true });
const LayerPlanSchema = LayerFragmentSchema.extend({
  harnessLayers: ReleaseHarnessLayerSchema.array(),
  missing: ReleaseHarnessLayerSchema.shape.harness.array(),
});

const die = (message) => {
  console.error(`release:artifacts: ${message}`);
  process.exit(1);
};

const required = (name) => {
  const value = process.env[name];
  if (!value) die(`${name} is not set; add the repository secret of the same name`);
  return value;
};

const stage = process.env.TUMPEL_STAGE || "dev";
const bucket = `tumpel-releases-${stage}`;

const storage = () => ({
  origin: `https://${required("CLOUDFLARE_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: required("R2_RELEASES_ACCESS_KEY_ID"),
    secretAccessKey: required("R2_RELEASES_SECRET_ACCESS_KEY"),
    region: "auto",
    service: "s3",
  },
});

const sha256 = (path) =>
  new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });

const send = (url, method, headers, body) =>
  new Promise((resolve, reject) => {
    const req = request(url, { method, headers, signal: AbortSignal.timeout(REQUEST_SECONDS * 1000) }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString() }));
      response.on("error", reject);
    });
    req.on("error", (error) => reject(new Error(`${method} ${new URL(url).pathname} failed: ${error.message}`)));
    if (body === undefined) req.end();
    else if (typeof body === "string") req.end(body);
    else {
      body.on("error", (error) => req.destroy(error));
      body.pipe(req);
    }
  });

const segmentsOf = (key) => [bucket, ...key.split("/")];

const exists = async (store, key) => {
  const url = await presignUrl(store.credentials, "HEAD", store.origin, segmentsOf(key), SIGNED_SECONDS, new Date());
  const { status } = await send(url, "HEAD", {});
  if (status === 200) return true;
  if (status === 404) return false;
  return die(`HEAD ${bucket}/${key} answered ${status}; check that the R2 token can read ${bucket}`);
};

const readJson = async (store, key) => {
  const url = await presignUrl(store.credentials, "GET", store.origin, segmentsOf(key), SIGNED_SECONDS, new Date());
  const { status, text } = await send(url, "GET", {});
  if (status === 404) return undefined;
  if (status !== 200) die(`GET ${bucket}/${key} answered ${status}; check that the R2 token can read ${bucket}`);
  return JSON.parse(text);
};

const put = async (store, key, digest, headers, body, size) => {
  const url = await presignUrl(store.credentials, "PUT", store.origin, segmentsOf(key), SIGNED_SECONDS, new Date(), [
    [CHECKSUM_HEADER, checksumOf(digest)],
  ]);
  const { status, text } = await send(
    url,
    "PUT",
    { ...headers, [CHECKSUM_HEADER]: checksumOf(digest), "content-length": String(size) },
    body,
  );
  if (status !== 200)
    throw new Error(`PUT ${bucket}/${key} answered ${status}: ${text}; check that the R2 token can write ${bucket}`);
  console.log(`uploaded ${key} (${size} bytes)`);
};

const putJson = async (store, key, value) => {
  const body = `${JSON.stringify(value, null, 2)}\n`;
  const digest = createHash("sha256").update(body).digest("hex");
  return put(
    store,
    key,
    digest,
    { "content-type": "application/json", "cache-control": "no-cache" },
    body,
    Buffer.byteLength(body),
  );
};

const uploadFile = async (store, key, path) => {
  const digest = await sha256(path);
  if (!key.endsWith(`/${digest}`))
    die(`${path} has digest ${digest}, but ${key} names another digest; rebuild the image`);
  const size = statSync(path).size;
  if (await exists(store, key)) {
    console.log(`kept ${key}`);
    return { digest, size };
  }
  await put(store, key, digest, { "content-type": "application/octet-stream" }, createReadStream(path), size);
  return { digest, size };
};

const architectureOf = (arch) => {
  const architecture = LAYER_ARCHITECTURES[arch];
  if (!architecture) die(`no architecture ${arch}; pass amd64 or arm64`);
  if (!ENABLED.has(architecture)) die(disabledReason(arch));
  return architecture;
};

const writeFragment = (fragmentPath, fragment) => {
  mkdirSync(dirname(fragmentPath), { recursive: true });
  writeFileSync(fragmentPath, `${JSON.stringify(fragment, null, 2)}\n`);
  console.log(fragmentPath);
};

const readFragments = (fragmentDir, schema, command) => {
  const files = readdirSync(fragmentDir, { recursive: true }).filter((name) => String(name).endsWith(".json"));
  if (files.length === 0) die(`${fragmentDir} holds no fragments; run release:artifacts ${command} first`);
  return files.map((name) => schema.parse(JSON.parse(readFileSync(join(fragmentDir, String(name)), "utf8"))));
};

const planLayers = async (arch, planPath) => {
  architectureOf(arch);
  const store = storage();
  const recipes = layerHarnesses().map((name) => layerRecipe(name, arch));
  const published = await Promise.all(recipes.map((recipe) => readJson(store, recipeKey(recipe))));
  const harnessLayers = published
    .filter((layer) => layer !== undefined)
    .map((layer) => ReleaseHarnessLayerSchema.parse(layer));
  const missing = recipes.filter((_, index) => published[index] === undefined).map((recipe) => recipe.harness.harness);
  for (const layer of harnessLayers)
    console.log(`kept layer ${layer.harness} ${layer.harnessVersion} ${arch} ${layer.layerDigest}`);
  for (const name of missing)
    console.log(`missing layer ${name} ${arch}; build it with npm run harness:layer -- ${name} ${arch}`);
  writeFragment(planPath, LayerPlanSchema.parse({ harnessLayers, missing }));
};

const uploadLayers = async (arch, planPath, layerDir, fragmentPath) => {
  const architecture = architectureOf(arch);
  const { harnessLayers, missing } = LayerPlanSchema.parse(JSON.parse(readFileSync(planPath, "utf8")));
  const store = storage();
  const built = missing.length === 0 ? [] : readdirSync(layerDir).filter((name) => /^[0-9a-f]{64}\.json$/.test(name));
  const manifests = built.map((name) => ({
    path: join(layerDir, name),
    manifest: HarnessLayerManifestSchema.parse(JSON.parse(readFileSync(join(layerDir, name), "utf8"))),
  }));
  const uploadLayer = async (name) => {
    const recipe = layerRecipe(name, arch);
    const match = manifests.find(({ manifest }) => manifest.recipeDigest === recipe.recipeDigest);
    if (!match)
      die(
        `${layerDir} holds no layer of recipe ${recipe.recipeDigest} for ${name}; build it with npm run harness:layer -- ${name} ${arch}`,
      );
    const { manifest, path } = match;
    if (manifest.architecture !== architecture)
      die(`${path} is built for ${manifest.architecture}, not ${architecture}`);
    const prefix = layerPrefix(recipe);
    const layer = await uploadFile(
      store,
      `${prefix}/${manifest.layerDigest}`,
      join(layerDir, `${manifest.layerDigest}.squashfs`),
    );
    const manifestDigest = await sha256(path);
    await uploadFile(store, `${prefix}/${manifestDigest}`, path);
    const released = ReleaseHarnessLayerSchema.parse({
      harness: recipe.harness.harness,
      harnessVersion: recipe.harness.harnessVersion,
      architecture,
      layerDigest: layer.digest,
      manifestDigest,
      sizeBytes: layer.size,
    });
    await putJson(store, recipeKey(recipe), released);
    console.log(`published layer ${name} ${recipe.harness.harnessVersion} ${arch} ${layer.digest}`);
    return released;
  };
  const uploaded = await Promise.all(missing.map(uploadLayer));
  writeFragment(fragmentPath, LayerFragmentSchema.parse({ harnessLayers: [...harnessLayers, ...uploaded] }));
};

const uploadBase = async (arch, baseDir, fragmentPath) => {
  const architecture = architectureOf(arch);
  const store = storage();
  const manifests = readdirSync(baseDir).filter((name) => /^[0-9a-f]{64}\.json$/.test(name));
  if (manifests.length !== 1)
    die(
      `${baseDir} holds ${manifests.length} <imageDigest>.json, not one; build the base with npm run guest:image -- base ${arch}`,
    );
  const manifestPath = join(baseDir, manifests[0]);
  const manifest = BaseImageManifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
  if (manifest.baseLayoutVersion !== BaseLayout.Version)
    die(
      `${manifestPath} carries base layout ${manifest.baseLayoutVersion}, this commit ${BaseLayout.Version}; build the base again`,
    );
  const prefix = `images/base/${arch}`;
  const image = await uploadFile(
    store,
    `${prefix}/${manifest.imageDigest}`,
    join(baseDir, `${manifest.imageDigest}.squashfs`),
  );
  const kernel = await uploadFile(
    store,
    `kernels/${arch}/${manifest.kernelDigest}`,
    join(baseDir, `${manifest.kernelDigest}.vmlinux`),
  );
  const manifestDigest = await sha256(manifestPath);
  await uploadFile(store, `${prefix}/${manifestDigest}`, manifestPath);
  writeFragment(
    fragmentPath,
    BaseFragmentSchema.parse({
      bases: [
        {
          architecture,
          imageDigest: image.digest,
          kernelDigest: kernel.digest,
          manifestDigest,
        },
      ],
    }),
  );
};

const headCommit = () => {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  const result = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
  if (result.status !== 0) die("git rev-parse HEAD failed; run in the repository or set GITHUB_SHA");
  return result.stdout.trim();
};

const publishImageRelease = async (baseFragmentDir) => {
  const imageReleaseVersion = process.env.GITHUB_REF_TYPE === "tag" ? process.env.GITHUB_REF_NAME : undefined;
  if (!imageReleaseVersion || !IMAGE_RELEASE_TAG.test(imageReleaseVersion))
    die(
      `publish an image release only from a tag images-vX.Y.Z; this run is on ${process.env.GITHUB_REF_NAME ?? "(no ref)"}`,
    );
  const bases = readFragments(baseFragmentDir, BaseFragmentSchema, "base").flatMap((fragment) => fragment.bases);
  for (const architecture of ENABLED) {
    const count = bases.filter((base) => base.architecture === architecture).length;
    if (count !== 1)
      die(`the base fragments hold ${count} ${architecture} bases; build one with npm run guest:image -- base`);
  }
  if (bases.length !== ENABLED.size)
    die("the base fragments include a disabled architecture; rebuild the enabled bases");
  const release = ImageReleaseSchema.parse({
    imageReleaseVersion,
    commit: headCommit(),
    guestProtocolVersion: GuestProtocol.Version,
    images: [],
    baseLayoutVersion: BaseLayout.Version,
    bases,
  });
  await putJson(storage(), IMAGE_RELEASE, release);
  console.log(`published ${bucket}/${IMAGE_RELEASE} for ${imageReleaseVersion} with ${bases.length} bases`);
};

const publishCommitLayers = async (layerFragmentDir) => {
  const commit = headCommit();
  const harnessLayers = readFragments(layerFragmentDir, LayerFragmentSchema, "layers").flatMap(
    (fragment) => fragment.harnessLayers,
  );
  for (const architecture of ENABLED) {
    for (const name of layerHarnesses()) {
      if (!harnessLayers.some((layer) => layer.architecture === architecture && layer.harness === name))
        die(`the layer fragments hold no ${architecture} layer of ${name}; run release:artifacts layers first`);
    }
  }
  await putJson(storage(), `layer-lists/${commit}.json`, CommitLayersSchema.parse({ commit, harnessLayers }));
};

const [command, ...args] = process.argv.slice(2);
if (command === "base" && args.length === 3) await uploadBase(...args);
else if (command === "image-release" && args.length === 1) await publishImageRelease(...args);
else if (command === "layer-plan" && args.length === 2) await planLayers(...args);
else if (command === "layers" && args.length === 4) await uploadLayers(...args);
else if (command === "commit-layers" && args.length === 1) await publishCommitLayers(...args);
else
  die(
    `usage: ${basename(process.argv[1])} base <amd64|arm64> <base dir> <fragment.json> | image-release <base fragment dir> | layer-plan <amd64|arm64> <plan.json> | layers <amd64|arm64> <plan.json> <layer dir> <fragment.json> | commit-layers <layer fragment dir>`,
  );
