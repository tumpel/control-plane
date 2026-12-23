import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const prebuild = (root, step, status = 0) => {
  const result = spawnSync(process.execPath, [SCRIPT, step], {
    env: { ...process.env, TUMPEL_PREBUILD_ROOT: root },
    encoding: "utf8",
  });
  assert.equal(result.status, status, result.stderr);
};

const read = (workspace, file) => readFileSync(join(workspace, file), "utf8").trim();

const blob = (workspace, file) =>
  spawnSync("git", ["rev-parse", `HEAD:${file}`], { cwd: workspace, encoding: "utf8" }).stdout.trim();

test("start writes a notice and installs nothing once the lockfile changes, also when postStartCommand then fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "prebuild-"));
  const workspace = join(root, "root/workspace");
  mkdirSync(join(workspace, ".devcontainer"), { recursive: true });
  git(workspace, "init", "--quiet");
  writeFileSync(
    join(workspace, ".devcontainer/devcontainer.json"),
    JSON.stringify({
      onCreateCommand: "echo install >> installs.log",
      postStartCommand: "echo start >> starts.log && ! grep lockfileVersion package-lock.json",
      customizations: { tumpel: { prebuild: { cacheKey: { files: ["package-lock.json", "app.lock"] } } } },
    }),
  );
  writeFileSync(join(workspace, ".gitignore"), "*.log\n");
  writeFileSync(join(workspace, ".gitattributes"), "*.lock text eol=crlf\n");
  writeFileSync(join(workspace, "package-lock.json"), "{}");
  writeFileSync(join(workspace, "app.lock"), "lock\r\n");
  git(workspace, "add", ".");
  git(workspace, "commit", "--quiet", "-m", "setup");

  prebuild(root, "run");
  assert.equal(read(workspace, "installs.log"), "install");
  const recorded = read(workspace, ".git/tumpel-prebuild-input");
  assert.equal(
    recorded,
    await inputDigest([
      { path: "app.lock", blobSha: blob(workspace, "app.lock") },
      { path: "package-lock.json", blobSha: blob(workspace, "package-lock.json") },
    ]),
  );

  rmSync(join(workspace, "app.lock"));
  git(workspace, "checkout", "--", "app.lock");
  assert.ok(readFileSync(join(workspace, "app.lock"), "utf8").includes("\r\n"));
  writeFileSync(join(workspace, "README.md"), "unrelated");
  git(workspace, "add", "README.md");
  git(workspace, "commit", "--quiet", "-m", "readme");
  prebuild(root, "start");
  assert.equal(read(workspace, "installs.log"), "install");
  assert.equal(read(workspace, "starts.log"), "start");
  assert.equal(read(workspace, ".git/tumpel-prebuild-digest"), recorded);
  assert.equal(existsSync(join(workspace, ".git/tumpel-prebuild-notice")), false);

  writeFileSync(join(workspace, "package-lock.json"), '{"lockfileVersion":3}');
  prebuild(root, "start", 1);
  assert.match(read(workspace, ".git/tumpel-prebuild-notice"), /^This checkout's dependencies differ/);
  assert.equal(read(workspace, "installs.log"), "install");
  assert.equal(read(workspace, "starts.log"), "start\nstart");
  const changed = read(workspace, ".git/tumpel-prebuild-digest");
  assert.match(changed, /^[0-9a-f]{64}$/);
  assert.notEqual(changed, recorded);
});

test("start treats a key whose parent directory a restored edit replaced with a file as absent", async () => {
  const root = mkdtempSync(join(tmpdir(), "prebuild-"));
  const workspace = join(root, "root/workspace");
  mkdirSync(join(workspace, ".devcontainer"), { recursive: true });
  mkdirSync(join(workspace, "config"), { recursive: true });
  git(workspace, "init", "--quiet");
  writeFileSync(
    join(workspace, ".devcontainer/devcontainer.json"),
    JSON.stringify({
      onCreateCommand: "echo install >> installs.log",
      postStartCommand: "echo start >> starts.log",
      customizations: { tumpel: { prebuild: { cacheKey: { files: ["config/package-lock.json"] } } } },
    }),
  );
  writeFileSync(join(workspace, ".gitignore"), "*.log\n");
  writeFileSync(join(workspace, "config/package-lock.json"), "{}");
  git(workspace, "add", ".");
  git(workspace, "commit", "--quiet", "-m", "setup");

  prebuild(root, "run");
  const recorded = read(workspace, ".git/tumpel-prebuild-input");

  rmSync(join(workspace, "config"), { recursive: true });
  writeFileSync(join(workspace, "config"), "restored edit");
  prebuild(root, "start");
  assert.equal(read(workspace, "installs.log"), "install");
  assert.equal(read(workspace, "starts.log"), "start");
  const digest = read(workspace, ".git/tumpel-prebuild-digest");
  assert.equal(digest, await inputDigest([]));
  assert.notEqual(digest, recorded);
});

for (const attributes of ["* text=auto", "* text eol=crlf"]) {
  test(`a clean checkout of a key file committed with CRLF keeps the key digest under ${attributes}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "prebuild-"));
    const workspace = join(root, "root/workspace");
    mkdirSync(join(workspace, ".devcontainer"), { recursive: true });
    git(workspace, "init", "--quiet");
    writeFileSync(join(workspace, "app.lock"), "lock\r\n");
    git(workspace, "-c", "core.autocrlf=false", "add", "app.lock");
    git(workspace, "commit", "--quiet", "-m", "lock");
    writeFileSync(
      join(workspace, ".devcontainer/devcontainer.json"),
      JSON.stringify({
        onCreateCommand: "echo install >> installs.log",
        customizations: { tumpel: { prebuild: { cacheKey: { files: ["app.lock"] } } } },
      }),
    );
    writeFileSync(join(workspace, ".gitignore"), "*.log\n");
    writeFileSync(join(workspace, ".gitattributes"), `${attributes}\n`);
    git(workspace, "add", ".devcontainer", ".gitignore", ".gitattributes");
    git(workspace, "commit", "--quiet", "-m", "setup");
    const committed = spawnSync("git", ["cat-file", "blob", "HEAD:app.lock"], { cwd: workspace, encoding: "utf8" });
    assert.equal(committed.stdout, "lock\r\n");
    const keyInputDigest = await inputDigest([{ path: "app.lock", blobSha: blob(workspace, "app.lock") }]);

    prebuild(root, "run");
    assert.equal(read(workspace, ".git/tumpel-prebuild-input"), keyInputDigest);

    rmSync(join(workspace, "app.lock"));
    git(workspace, "checkout", "--", "app.lock");
    prebuild(root, "start");
    assert.equal(read(workspace, "installs.log"), "install");
    assert.equal(read(workspace, ".git/tumpel-prebuild-digest"), keyInputDigest);
  });
}

test("start treats a key file a restored edit replaced with a directory as absent", async () => {
  const root = mkdtempSync(join(tmpdir(), "prebuild-"));
  const workspace = join(root, "root/workspace");
  mkdirSync(join(workspace, ".devcontainer"), { recursive: true });
  git(workspace, "init", "--quiet");
  writeFileSync(
    join(workspace, ".devcontainer/devcontainer.json"),
    JSON.stringify({
      onCreateCommand: "echo install >> installs.log",
      customizations: { tumpel: { prebuild: { cacheKey: { files: ["package-lock.json"] } } } },
    }),
  );
  writeFileSync(join(workspace, ".gitignore"), "*.log\n");
  writeFileSync(join(workspace, "package-lock.json"), "{}");
  git(workspace, "add", ".");
  git(workspace, "commit", "--quiet", "-m", "setup");

  prebuild(root, "run");
  const recorded = read(workspace, ".git/tumpel-prebuild-input");

  rmSync(join(workspace, "package-lock.json"));
  mkdirSync(join(workspace, "package-lock.json"));
  writeFileSync(join(workspace, "package-lock.json/part.json"), "{}");
  prebuild(root, "start");
  assert.equal(read(workspace, "installs.log"), "install");
  const digest = read(workspace, ".git/tumpel-prebuild-digest");
  assert.equal(digest, await inputDigest([]));
  assert.notEqual(digest, recorded);
});
