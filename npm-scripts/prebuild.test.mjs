import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inputDigest } from "../packages/control-plane/src/input-digest.ts";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "prebuild.mjs");

const git = (cwd, ...args) => {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
};

const prebuild = (root, step) => {
  const result = spawnSync(process.execPath, [SCRIPT, step], {
    env: { ...process.env, TUMPEL_PREBUILD_ROOT: root },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
};

const read = (workspace, file) => readFileSync(join(workspace, file), "utf8").trim();

test("start skips the install on the recorded digest and installs again once the lockfile changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "prebuild-"));
  const workspace = join(root, "root/workspace");
  mkdirSync(join(workspace, ".devcontainer"), { recursive: true });
  git(workspace, "init", "--quiet");
  writeFileSync(
    join(workspace, ".devcontainer/devcontainer.json"),
    JSON.stringify({
      onCreateCommand: "echo install >> installs.log",
      postStartCommand: "echo start >> starts.log",
      customizations: { tumpel: { prebuild: { cacheKey: { files: ["package-lock.json"] } } } },
    }),
  );
  writeFileSync(join(workspace, ".gitignore"), "*.log\n");
  writeFileSync(join(workspace, "package-lock.json"), "{}");
  git(workspace, "add", ".");
  git(workspace, "commit", "--quiet", "-m", "setup");

  prebuild(root, "run");
  assert.equal(read(workspace, "installs.log"), "install");
  const recorded = read(workspace, ".git/tumpel-prebuild-input");
  const lockBlob = spawnSync("git", ["rev-parse", "HEAD:package-lock.json"], { cwd: workspace, encoding: "utf8" });
  assert.equal(recorded, await inputDigest([{ path: "package-lock.json", blobSha: lockBlob.stdout.trim() }]));

  writeFileSync(join(workspace, "README.md"), "unrelated");
  git(workspace, "add", "README.md");
  git(workspace, "commit", "--quiet", "-m", "readme");
  prebuild(root, "start");
  assert.equal(read(workspace, "installs.log"), "install");
  assert.equal(read(workspace, "starts.log"), "start");
  assert.equal(read(workspace, ".git/tumpel-prebuild-digest"), recorded);

  writeFileSync(join(workspace, "package-lock.json"), '{"lockfileVersion":3}');
  prebuild(root, "start");
  assert.equal(read(workspace, "installs.log"), "install\ninstall");
  assert.equal(read(workspace, "starts.log"), "start\nstart");
  const changed = read(workspace, ".git/tumpel-prebuild-digest");
  assert.match(changed, /^[0-9a-f]{64}$/);
  assert.notEqual(changed, recorded);
});
