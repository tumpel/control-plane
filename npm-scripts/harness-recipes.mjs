import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync } from "node:fs";
import { basename, join } from "node:path";
import { GuestHarnessSchema } from "@tumpel/schemas";
import { HARNESS_CATALOG } from "../packages/control-plane/src/harness-catalog.ts";
import {
  CLONE_SECONDS,
  ENVIRONMENT,
  HARNESS_RUNS,
  NODE_ARCH,
  TURN_PROTOCOLS,
  uvArchive,
  WORKING_DIRECTORY,
} from "./guest-image-settings.mjs";

export const LAYER_ROOT = "/opt/harness";
export const MKSQUASHFS_FLAGS = ["-comp", "zstd", "-all-root", "-all-time", "0", "-mkfs-time", "0"];
export const LAYER_ARCHITECTURES = { amd64: "Amd64", arm64: "Arm64" };
export const PI_TURN_HOOK = "pi-turn-hook.mjs";

const BUILD_SOURCES = ["harness-recipes.mjs", "harness-layer.mjs"].map((name) =>
  readFileSync(new URL(`./${name}`, import.meta.url), "utf8"),
);
const PI_TURN_HOOK_SOURCE = readFileSync(new URL(`./${PI_TURN_HOOK}`, import.meta.url), "utf8");

export const layerHarnesses = () => [
  "Shell",
  ...HARNESS_CATALOG.filter((entry) => TURN_PROTOCOLS.has(entry.harness)).map((entry) => entry.harness),
];

const rootOf = (harness, harnessVersion) => `${LAYER_ROOT}/${harness}/${harnessVersion}`;

const guestHarness = (fields, statePaths) => ({ ...GuestHarnessSchema.parse(fields), statePaths });

const shellRecipe = () => ({
  harness: guestHarness(
    {
      harness: "Shell",
      harnessVersion: "1",
      protocol: "ShellLines",
      command: ["/bin/sh", "-s"],
      workingDirectory: WORKING_DIRECTORY,
      cloneSeconds: CLONE_SECONDS,
      environment: ENVIRONMENT,
      fixedVariables: [],
    },
    [],
  ),
  install: { kind: "None" },
});

const catalogRecipe = (name, arch) => {
  const entry = HARNESS_CATALOG.find((candidate) => candidate.harness === name);
  if (!entry) throw new Error(`the catalog has no harness ${name}; pass one of ${layerHarnesses().join(", ")}`);
  if (!TURN_PROTOCOLS.has(entry.harness))
    throw new Error(`the guest has no turn protocol for ${entry.harness} yet; build ${layerHarnesses().join(" or ")}`);
  const run = HARNESS_RUNS[entry.harness];
  const root = rootOf(entry.harness, entry.harnessVersion);
  const flags = entry.harness === "PiDev" ? [...run.flags, "--extension", `${root}/${PI_TURN_HOOK}`] : run.flags;
  const harness = guestHarness(
    {
      harness: entry.harness,
      harnessVersion: entry.harnessVersion,
      protocol: run.protocol,
      command: [`${root}/bin/${run.binary}`, ...flags],
      workingDirectory: WORKING_DIRECTORY,
      cloneSeconds: CLONE_SECONDS,
      environment: ENVIRONMENT,
      fixedVariables: run.fixedVariables,
    },
    run.statePaths,
  );
  return { harness, install: installOf(entry, run, arch, root) };
};

const installOf = (entry, run, arch, root) => {
  const recipe = entry.installRecipe;
  if (recipe.kind === "UvTool") {
    const wheel = recipe.wheels.find((each) => each.architecture === LAYER_ARCHITECTURES[arch]);
    if (!wheel)
      throw new Error(
        `the install recipe of ${entry.harness} ${entry.harnessVersion} names no wheel for ${LAYER_ARCHITECTURES[arch]}; add one in harness-catalog.ts`,
      );
    return {
      kind: "UvTool",
      package: recipe.package,
      version: recipe.packageVersion,
      python: recipe.python,
      url: wheel.url,
      digest: wheel.sha256,
      uv: uvArchive(arch),
      root,
      layerChecks: run.layerChecks,
    };
  }
  if (recipe.kind === "Npm") {
    return {
      kind: "NpmNative",
      package: `${recipe.package}-linux-${NODE_ARCH[arch]}`,
      version: recipe.packageVersion,
      cpu: NODE_ARCH[arch],
      binary: run.binary,
    };
  }
  const archive = recipe.archives.find((each) => each.architecture === LAYER_ARCHITECTURES[arch]);
  if (!archive)
    throw new Error(
      `the install recipe of ${entry.harness} ${entry.harnessVersion} names no archive for ${LAYER_ARCHITECTURES[arch]}; add one in harness-catalog.ts`,
    );
  return {
    kind: recipe.kind,
    url: archive.url,
    digest: archive.sha256,
    stripComponents: recipe.stripComponents,
    binaryPath: archive.binaryPath,
    siblingBinaryPaths: archive.siblingBinaryPaths,
    version: entry.harnessVersion,
    binary: run.binary,
  };
};

const unpackCommand = (archive, bin, install) => {
  if (install.kind === "Archive")
    return ["tar", ["-xzf", archive, "-C", bin, `--strip-components=${install.stripComponents}`, "--no-same-owner"]];
  if (install.stripComponents !== 0)
    throw new Error(`unzip cannot strip path components; set stripComponents to 0 for ${install.url}`);
  return ["unzip", ["-q", archive, "-d", bin]];
};

export const extractArchive = (archive, bin, install) => {
  const [command, args] = unpackCommand(archive, bin, install);
  const result = spawnSync(command, args, { stdio: ["ignore", "inherit", "inherit"] });
  if (result.status !== 0)
    throw new Error(`${command} could not unpack ${install.url}; it exited with ${result.status ?? result.signal}`);
  const place = (path, name) => {
    const unpacked = join(bin, path);
    if (!existsSync(unpacked))
      throw new Error(`${install.url} holds no ${path}; check the install recipe in harness-catalog.ts`);
    const installed = join(bin, name);
    if (unpacked !== installed) renameSync(unpacked, installed);
    chmodSync(installed, 0o755);
  };
  place(install.binaryPath, install.binary);
  for (const path of install.siblingBinaryPaths) place(path, basename(path));
};

export const layerRecipe = (name, arch) => {
  if (!LAYER_ARCHITECTURES[arch]) throw new Error(`no architecture ${arch}; pass amd64 or arm64`);
  const recipe = name === "Shell" ? shellRecipe() : catalogRecipe(name, arch);
  const digest = createHash("sha256")
    .update(JSON.stringify({ arch, harness: recipe.harness, install: recipe.install, flags: MKSQUASHFS_FLAGS }))
    .update(BUILD_SOURCES.join("\n"));
  if (name === "PiDev") digest.update(PI_TURN_HOOK_SOURCE);
  const recipeDigest = digest.digest("hex");
  return {
    ...recipe,
    arch,
    architecture: LAYER_ARCHITECTURES[arch],
    root: rootOf(recipe.harness.harness, recipe.harness.harnessVersion),
    recipeDigest,
  };
};

export const recipeKey = (recipe) =>
  `layers/${recipe.harness.harness}/${recipe.harness.harnessVersion}/${recipe.arch}/recipes/${recipe.recipeDigest}`;

export const layerPrefix = (recipe) =>
  `layers/${recipe.harness.harness}/${recipe.harness.harnessVersion}/${recipe.arch}`;
