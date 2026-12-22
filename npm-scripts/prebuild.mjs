#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DEVCONTAINER_PATHS,
  describeFinding,
  readDevcontainer,
  resolveContainerEnv,
  SETUP_COMMANDS,
  START_COMMANDS,
} from "../packages/control-plane/src/devcontainer.ts";
import { inputDigest, keyMatcher } from "../packages/control-plane/src/input-digest.ts";

const USAGE = `usage:
  prebuild.mjs run
    Runs in a prebuild's setup box with the repository checked out at /root/workspace at the
    build's commit. Reads .devcontainer/devcontainer.json or .devcontainer.json; with neither,
    fails DevcontainerMissing. Runs onCreateCommand, updateContentCommand and postCreateCommand in
    the workspace with the environment tumpel-guest starts it with plus containerEnv, then records
    the input digest of the cache key files in .git/tumpel-prebuild-input, so the layer the box's
    snapshot becomes holds it.
  prebuild.mjs start
    Runs in a box booted from a prebuild layer, right after tumpel-guest pulls the session's
    branch and restores its work. Computes the input digest of the cache key files in the worktree
    the way the control plane does at a commit; with no devcontainer.json, fails
    DevcontainerMissing. When it differs from the digest the layer recorded, runs the setup commands again with
    the session's environment, so the install matches the checkout. Then runs postStartCommand
    and writes the checkout digest to .git/tumpel-prebuild-digest, where tumpel-guest reads it.
  The guest bounds each step and stops it with the commands it started.`;

const WORKSPACE = "root/workspace";
const RECORDED_DIGEST = ".git/tumpel-prebuild-input";
const CHECKOUT_DIGEST = ".git/tumpel-prebuild-digest";

const die = (message) => {
  console.error(`prebuild: ${message}`);
  process.exit(1);
};

const checked = (devcontainer) => {
  if (devcontainer.findings.length > 0) die(devcontainer.findings.map(describeFinding).join("\nprebuild: "));
  return devcontainer;
};

const devcontainerPath = (workspace) =>
  DEVCONTAINER_PATHS.map((candidate) => join(workspace, candidate)).find((candidate) => existsSync(candidate));

const loadDevcontainer = (path) => ({ path, ...checked(readDevcontainer(readFileSync(path, "utf8"), path)) });

const requiredDevcontainer = (workspace) => {
  const path = devcontainerPath(workspace);
  if (path === undefined)
    die(
      `DevcontainerMissing: ${workspace} holds neither .devcontainer/devcontainer.json nor .devcontainer.json; commit one, such as a tumpel prebuild template, then set the configuration Active`,
    );
  return loadDevcontainer(path);
};

const runCommand = (command, cwd, env) =>
  new Promise((resolveRun) => {
    console.log(`prebuild: running ${command.label}`);
    const child = spawn(command.file, command.args, { cwd, env, stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", (error) => resolveRun(`${command.label} could not start (${error.message})`));
    child.on("exit", (code, signal) =>
      resolveRun(code === 0 ? undefined : `${command.label} exited with ${code ?? signal}`),
    );
  });

const runLifecycle = async (workspace, env, devcontainer, names, prefix) => {
  for (const name of names) {
    const failures = (
      await Promise.all(
        devcontainer.commands
          .filter((command) => command.lifecycle === name)
          .map((command) => runCommand(command, workspace, env)),
      )
    ).filter(Boolean);
    if (failures.length > 0) die(`${prefix}: ${failures.join("; ")}; fix ${name} in ${devcontainer.path}`);
  }
};

const checkout = (workspace) => {
  const stat = existsSync(workspace) ? lstatSync(workspace) : undefined;
  if (stat === undefined || !stat.isDirectory() || !existsSync(join(workspace, ".git", "config")))
    die(
      `NoCheckout: ${workspace} is not a directory holding a git checkout; check the repository out there, not through a symlink`,
    );
};

const INDEX_ENTRY = /^(?:100\d{3} ([0-9a-f]+) 0|\d{6} [0-9a-f]+ \d)\t(.*)$/s;

const matchedFiles = (workspace, patterns) =>
  new Promise((resolveList) => {
    const matches = keyMatcher(patterns);
    const matched = new Map();
    let pending = "";
    const listing = spawn("git", ["ls-files", "-z", "--stage", "--cached", "--others", "--exclude-standard"], {
      cwd: workspace,
      stdio: ["ignore", "pipe", "inherit"],
    });
    listing.stdout.setEncoding("utf8");
    listing.stdout.on("data", (chunk) => {
      const entries = (pending + chunk).split("\0");
      pending = entries.pop();
      for (const entry of entries) {
        const [, indexSha, path = entry] = INDEX_ENTRY.exec(entry) ?? [];
        if (matches(path)) matched.set(path, indexSha);
      }
    });
    listing.on("error", (error) => die(`git ls-files could not run (${error.message}) in ${workspace}`));
    listing.on("close", (code) => {
      if (code !== 0) die(`git ls-files in ${workspace} exited with ${code}`);
      resolveList([...matched]);
    });
  });

const worktreeStat = (path) => {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOTDIR") return undefined;
    throw error;
  }
};

const gitOutput = (workspace, path, args) => {
  const result = spawnSync("git", args, { cwd: workspace, maxBuffer: Number.POSITIVE_INFINITY });
  if (result.error !== undefined) die(`git ${args[0]} could not run (${result.error.message}) in ${workspace}`);
  if (result.status !== 0) die(`git ${args[0]} on ${path} in ${workspace} exited with ${result.status}`);
  return result.stdout;
};

const matchesIndex = (workspace, path, indexSha) => {
  const checkedOut = gitOutput(workspace, path, ["cat-file", "--filters", `--path=${path}`, indexSha]);
  return checkedOut.equals(readFileSync(join(workspace, path)));
};

const blobSha = (workspace, path, indexSha) => {
  const absolute = join(workspace, path);
  const stat = worktreeStat(absolute);
  if (stat === undefined || stat.isDirectory()) return undefined;
  if (stat.isSymbolicLink()) {
    const link = readlinkSync(absolute, { encoding: "buffer" });
    return createHash("sha1").update(`blob ${link.length}\0`).update(link).digest("hex");
  }
  if (indexSha !== undefined && matchesIndex(workspace, path, indexSha)) return indexSha;
  const hashed = gitOutput(workspace, path, ["hash-object", `--path=${path}`, "--", absolute]);
  return hashed.toString("utf8").trim();
};

const checkoutDigest = async (workspace, devcontainer) => {
  const matched = await matchedFiles(workspace, devcontainer.cacheKey ?? []);
  const files = [...matched].flatMap(([path, indexSha]) => {
    const sha = blobSha(workspace, path, indexSha);
    return sha === undefined ? [] : [{ path, blobSha: sha }];
  });
  return inputDigest(files);
};

const workspaceOf = () => {
  const workspace = join(resolve(process.env.TUMPEL_PREBUILD_ROOT ?? "/"), WORKSPACE);
  checkout(workspace);
  return workspace;
};

const run = async () => {
  const workspace = workspaceOf();
  console.log(`prebuild: running the setup step of ${workspace}`);
  const devcontainer = requiredDevcontainer(workspace);
  const digest = await checkoutDigest(workspace, devcontainer);
  const env = resolveContainerEnv(process.env, devcontainer.containerEnv);
  await runLifecycle(workspace, env, devcontainer, SETUP_COMMANDS, "BuildFailed");
  writeFileSync(join(workspace, RECORDED_DIGEST), `${digest}\n`);
  console.log(`prebuild: recorded input digest ${digest}`);
};

const start = async () => {
  const workspace = workspaceOf();
  const recordedPath = join(workspace, RECORDED_DIGEST);
  if (!existsSync(recordedPath))
    die(`NoRecordedDigest: ${recordedPath} is missing, so ${workspace} was not set up by prebuild.mjs run`);
  const recorded = readFileSync(recordedPath, "utf8").trim();
  const devcontainer = requiredDevcontainer(workspace);
  const digest = await checkoutDigest(workspace, devcontainer);
  const env = resolveContainerEnv(process.env, devcontainer.containerEnv);
  if (digest === recorded) console.log(`prebuild: the key files match the prebuild (${digest}), so no install runs`);
  else {
    console.log(`prebuild: the key files changed from ${recorded} to ${digest}, so the setup commands run again`);
    await runLifecycle(workspace, env, devcontainer, SETUP_COMMANDS, "InstallFailed");
  }
  await runLifecycle(workspace, env, devcontainer, START_COMMANDS, "PostStartFailed");
  writeFileSync(join(workspace, CHECKOUT_DIGEST), `${digest}\n`);
};

const [command, ...args] = process.argv.slice(2);
if (command === "run" && args.length === 0) await run();
else if (command === "start" && args.length === 0) await start();
else die(USAGE);
