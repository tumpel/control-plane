#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { HarnessLayerManifestSchema } from "@tumpel/schemas";
import { extractArchive, layerHarnesses, layerRecipe, MKSQUASHFS_FLAGS, PI_TURN_HOOK } from "./harness-recipes.mjs";
import { disabledReason, RELEASE_ARCHITECTURES } from "./release-architectures.mjs";

const OUT = process.env.TUMPEL_LAYER_DIR ?? join(homedir(), "development", ".tmp", "tumpel-layers");
const HOST_ARCH = { x64: "amd64", arm64: "arm64" };

const die = (message) => {
  console.error(`harness:layer: ${message}`);
  process.exit(1);
};

const tool = (name) => {
  const found = [...(process.env.PATH ?? "").split(":"), "/usr/sbin", "/sbin"]
    .map((dir) => join(dir, name))
    .find((path) => existsSync(path));
  if (!found) die(`${name} is not installed; install squashfs-tools 4.6.1 or newer on the build machine`);
  return found;
};

const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { stdio: ["ignore", "inherit", "inherit"], ...options });
  if (result.status !== 0) die(`${command} ${args.join(" ")} exited with ${result.status ?? result.signal}`);
  return result;
};

const sha256 = (path) =>
  new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });

export const installNpmNative = (install, work) => {
  const npm = process.env.npm_execpath;
  if (!npm) die("npm_execpath is not set; run this through npm run");
  const prefix = join(work, "npm");
  mkdirSync(prefix, { recursive: true });
  run(process.execPath, [
    npm,
    "install",
    "--prefix",
    prefix,
    "--omit=dev",
    "--no-audit",
    "--no-fund",
    "--no-save",
    "--cpu",
    install.cpu,
    "--os",
    "linux",
    "--libc",
    "glibc",
    "--ignore-scripts",
    `${install.package}@${install.version}`,
  ]);
  const installed = join(prefix, "node_modules", install.package, install.binary);
  if (!existsSync(installed))
    die(`npm installed no ${installed}; check that ${install.package}@${install.version} is published`);
  return installed;
};

const download = async ({ url, digest }, path) => {
  const response = await fetch(url);
  if (!response.ok) die(`downloading ${url} answered ${response.status}; check its pin`);
  writeFileSync(path, Buffer.from(await response.arrayBuffer()));
  const actual = await sha256(path);
  if (actual !== digest) die(`${url} has digest ${actual}, the pin is ${digest}; refusing a changed artifact`);
  return path;
};

export const installArchive = async (install, tree, work) => {
  const archive = await download(install, join(work, "archive"));
  extractArchive(archive, join(tree, "bin"), install);
};

export const relocate = (tree, root) => {
  for (const entry of readdirSync(tree, { recursive: true, withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue;
    const link = join(entry.parentPath, entry.name);
    const target = readlinkSync(link);
    if (!target.startsWith(`${tree}/`)) continue;
    rmSync(link);
    symlinkSync(relative(dirname(link), target), link);
  }
  const config = join(tree, "pyvenv.cfg");
  writeFileSync(config, readFileSync(config, "utf8").replace(`home = ${tree}/`, `home = ${root}/`));
};

export const installUvTool = async (install, arch, tree, work) => {
  if (HOST_ARCH[process.arch] !== arch)
    die(`uv installs ${install.package} for the build machine; build ${arch} on ${arch}`);
  const wheel = await download(install, join(work, basename(new URL(install.url).pathname)));
  const uvDir = join(work, "uv");
  mkdirSync(uvDir, { recursive: true });
  run("tar", [
    "-xzf",
    await download(install.uv, join(work, "uv.tar.gz")),
    "-C",
    uvDir,
    "--strip-components=1",
    "--no-same-owner",
  ]);
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: work,
    UV_NO_CONFIG: "1",
    UV_CACHE_DIR: join(work, "uv-cache"),
    UV_PYTHON_INSTALL_DIR: join(tree, "python"),
    UV_PYTHON_PREFERENCE: "only-managed",
    UV_LINK_MODE: "copy",
    UV_COMPILE_BYTECODE: "1",
    UV_NO_BUILD: "1",
  };
  const uv = join(uvDir, "uv");
  run(uv, ["venv", "--quiet", "--relocatable", "--allow-existing", "--python", install.python, tree], { env });
  run(uv, ["pip", "install", "--quiet", "--python", tree, wheel], { env });
  relocate(tree, install.root);
};

const checkPackedLayer = (recipe, layer, work) => {
  const unpacked = join(work, "check");
  run("unsquashfs", ["-q", "-d", unpacked, layer], { stdio: ["ignore", "ignore", "inherit"] });
  run("chmod", ["-R", "a-w", unpacked]);
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: work,
    ...Object.fromEntries(recipe.harness.fixedVariables.map(({ name, value }) => [name, value])),
  };
  try {
    for (const [binary, ...args] of recipe.install.layerChecks)
      run(join(unpacked, "bin", binary), args, { env, stdio: ["ignore", "ignore", "inherit"] });
  } finally {
    run("chmod", ["-R", "u+w", unpacked]);
  }
};

export const installPiTurnHook = (tree) => {
  copyFileSync(fileURLToPath(new URL(`./${PI_TURN_HOOK}`, import.meta.url)), join(tree, PI_TURN_HOOK));
};

export const assembleLayerTree = async (name, arch, work) => {
  const recipe = layerRecipe(name, arch);
  const tree = join(work, "tree");
  mkdirSync(join(tree, "bin"), { recursive: true });
  if (recipe.install.kind === "NpmNative") {
    const bin = join(tree, "bin", recipe.install.binary);
    copyFileSync(installNpmNative(recipe.install, work), bin);
    chmodSync(bin, 0o755);
  }
  if (recipe.install.kind === "Archive" || recipe.install.kind === "Zip")
    await installArchive(recipe.install, tree, work);
  if (recipe.install.kind === "UvTool") await installUvTool(recipe.install, arch, tree, work);
  if (name === "PiDev") installPiTurnHook(tree);
  writeFileSync(join(tree, "tumpel-harness.json"), `${JSON.stringify(recipe.harness, null, 2)}\n`);
  return { recipe, tree };
};

const buildLayer = async (name, arch) => {
  const mksquashfs = tool("mksquashfs");
  const work = join(OUT, `.build-${process.pid}`);
  try {
    const { recipe, tree } = await assembleLayerTree(name, arch, work);
    run("chmod", ["-R", "u+rwX,go+rX,go-w", tree]);
    const layer = join(work, "layer.squashfs");
    run(mksquashfs, [tree, layer, ...MKSQUASHFS_FLAGS], { stdio: ["ignore", "ignore", "inherit"] });
    if (recipe.install.kind === "UvTool") checkPackedLayer(recipe, layer, work);
    const layerDigest = await sha256(layer);
    renameSync(layer, join(OUT, `${layerDigest}.squashfs`));
    const manifest = HarnessLayerManifestSchema.parse({
      layerDigest,
      recipeDigest: recipe.recipeDigest,
      architecture: recipe.architecture,
      harness: recipe.harness,
    });
    const manifestPath = join(OUT, `${layerDigest}.json`);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(manifestPath);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
};

const main = async () => {
  const [name, arch = HOST_ARCH[process.arch]] = process.argv.slice(2);
  if (!name)
    die(`pass a harness and an architecture: npm run harness:layer -- <${layerHarnesses().join("|")}> <amd64|arm64>`);
  if (!RELEASE_ARCHITECTURES.includes(arch)) die(disabledReason(arch));
  await buildLayer(name, arch);
};

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
