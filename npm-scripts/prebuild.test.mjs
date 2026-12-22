import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "prebuild.mjs");

const DEVCONTAINER = JSON.stringify({
  onCreateCommand: "echo install >> installs.log",
  postStartCommand: "echo start >> starts.log",
  customizations: { tumpel: { prebuild: { cacheKey: { files: ["package-lock.json"] } } } },
});

const git = (cwd, ...args) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
};

const commit = (workspace, path, text) => {
  mkdirSync(dirname(join(workspace, path)), { recursive: true });
  writeFileSync(join(workspace, path), text);
  git(workspace, "add", path);
  git(workspace, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", path);
};

const prebuild = (root, step) => {
  const result = spawnSync(process.execPath, [SCRIPT, step], {
    env: { ...process.env, TUMPEL_PREBUILD_ROOT: root },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
};

const lines = (workspace, file) => readFileSync(join(workspace, file), "utf8").trim().split("\n");
const read = (workspace, file) => readFileSync(join(workspace, file), "utf8").trim();

test("start skips the install on the recorded digest and installs again once the lockfile changes", () => {
  const root = mkdtempSync(join(tmpdir(), "prebuild-"));
  const workspace = join(root, "root/workspace");
  mkdirSync(workspace, { recursive: true });
  git(workspace, "init", "--quiet");
  commit(workspace, ".devcontainer/devcontainer.json", DEVCONTAINER);
  commit(workspace, "package-lock.json", "{}");

  prebuild(root, "run");
  assert.deepEqual(lines(workspace, "installs.log"), ["install"]);
  const recorded = read(workspace, ".git/tumpel-prebuild-input");
  assert.match(recorded, /^[0-9a-f]{64}$/);

  commit(workspace, "README.md", "unrelated");
  prebuild(root, "start");
  assert.deepEqual(lines(workspace, "installs.log"), ["install"]);
  assert.deepEqual(lines(workspace, "starts.log"), ["start"]);
  assert.equal(read(workspace, ".git/tumpel-prebuild-digest"), recorded);

  commit(workspace, "package-lock.json", '{"lockfileVersion":3}');
  prebuild(root, "start");
  assert.deepEqual(lines(workspace, "installs.log"), ["install", "install"]);
  assert.deepEqual(lines(workspace, "starts.log"), ["start", "start"]);
  const changed = read(workspace, ".git/tumpel-prebuild-digest");
  assert.match(changed, /^[0-9a-f]{64}$/);
  assert.notEqual(changed, recorded);
});
