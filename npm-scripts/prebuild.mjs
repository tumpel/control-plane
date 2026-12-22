#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DEVCONTAINER_PATHS,
  describeFinding,
  readDevcontainer,
  resolveContainerEnv,
  SETUP_COMMANDS,
  START_COMMANDS,
} from "../packages/control-plane/src/devcontainer.ts";
import { inputDigest, keyFiles } from "../packages/control-plane/src/input-digest.ts";

const USAGE = `usage:
  prebuild.mjs run
    Runs in a prebuild's setup box with the repository checked out at /root/workspace at the
    build's commit. Reads .devcontainer/devcontainer.json or .devcontainer.json; with neither,
    fails DevcontainerMissing. Runs onCreateCommand, updateContentCommand and postCreateCommand in
    the workspace with the environment tumpel-guest starts it with plus containerEnv, then records
    the input digest of the cache key files at HEAD in .git/tumpel-prebuild-input, so the layer
    the box's snapshot becomes holds it.
  prebuild.mjs start
    Runs in a box booted from a prebuild layer, right after tumpel-guest pulls the session's
    branch. Computes the input digest of the cache key files at HEAD the way the control plane
    does. When it differs from the digest the layer recorded, runs the setup commands again with
    the session's environment, so the install matches the checkout. Then runs postStartCommand
    and writes the checkout digest to .git/tumpel-prebuild-digest, where tumpel-guest reads it.
  TUMPEL_PREBUILD_SECONDS bounds the commands of one step, 3600 by default.`;

const WORKSPACE = "root/workspace";
const RECORDED_DIGEST = ".git/tumpel-prebuild-input";
const CHECKOUT_DIGEST = ".git/tumpel-prebuild-digest";
const BUILD_SECONDS = Number(process.env.TUMPEL_PREBUILD_SECONDS ?? 3600);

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

const killGroup = (pid) => {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
};

const runCommand = (command, cwd, env, deadline) =>
  new Promise((resolveRun) => {
    console.log(`prebuild: running ${command.label}`);
    const child = spawn(command.file, command.args, {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
    });
    const timer = setTimeout(() => killGroup(child.pid), Math.max(deadline - Date.now(), 0));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolveRun(`${command.label} could not start (${error.message})`);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      killGroup(child.pid);
      if (code === 0) resolveRun(undefined);
      else if (Date.now() >= deadline)
        resolveRun(`${command.label} ran past the ${BUILD_SECONDS} s budget (TUMPEL_PREBUILD_SECONDS)`);
      else resolveRun(`${command.label} exited with ${code ?? signal}`);
    });
  });

const runLifecycle = async (workspace, env, devcontainer, names, prefix) => {
  const deadline = Date.now() + BUILD_SECONDS * 1000;
  for (const name of names) {
    const failures = (
      await Promise.all(
        devcontainer.commands
          .filter((command) => command.lifecycle === name)
          .map((command) => runCommand(command, workspace, env, deadline)),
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

const headFiles = (workspace) => {
  const listed = spawnSync("git", ["ls-tree", "-r", "-z", "HEAD"], { cwd: workspace, encoding: "utf8" });
  if (listed.error) die(`git could not run (${listed.error.message}); run the prebuild in a tumpel guest image`);
  if (listed.status !== 0) die(`git ls-tree -r HEAD in ${workspace} failed: ${listed.stderr.trim()}`);
  return listed.stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf("\t");
      const [, type, blobSha] = entry.slice(0, tab).split(" ");
      return { type, path: entry.slice(tab + 1), blobSha };
    })
    .filter((entry) => entry.type === "blob")
    .map(({ path, blobSha }) => ({ path, blobSha }));
};

const checkoutDigest = (workspace, devcontainer) =>
  inputDigest(devcontainer?.cacheKey ? keyFiles(headFiles(workspace), devcontainer.cacheKey) : []);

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
  const path = devcontainerPath(workspace);
  const devcontainer = path === undefined ? null : loadDevcontainer(path);
  const digest = await checkoutDigest(workspace, devcontainer);
  if (devcontainer !== null) {
    const env = resolveContainerEnv(process.env, devcontainer.containerEnv);
    if (digest === recorded) console.log(`prebuild: the key files match the prebuild (${digest}), so no install runs`);
    else {
      console.log(`prebuild: the key files changed from ${recorded} to ${digest}, so the setup commands run again`);
      await runLifecycle(workspace, env, devcontainer, SETUP_COMMANDS, "InstallFailed");
    }
    await runLifecycle(workspace, env, devcontainer, START_COMMANDS, "PostStartFailed");
  }
  writeFileSync(join(workspace, CHECKOUT_DIGEST), `${digest}\n`);
};

const [command, ...args] = process.argv.slice(2);
if (command === "run" && args.length === 0) await run();
else if (command === "start" && args.length === 0) await start();
else die(USAGE);
