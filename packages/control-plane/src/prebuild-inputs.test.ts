import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Fetch } from "./github.ts";
import { type InputFile, inputDigest, keyFiles } from "./input-digest.ts";
import { readBranchTree } from "./prebuild-inputs.ts";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

const FIXTURE: InputFile[] = [
  { path: "package-lock.json", blobSha: "a1" },
  { path: ".devcontainer/devcontainer.json", blobSha: "b2" },
  { path: "crates/core/Cargo.toml", blobSha: "c3" },
  { path: "Cargo.lock", blobSha: "d4" },
  { path: "Cargo.toml", blobSha: "e5" },
  { path: "vendor/Cargo.toml", blobSha: "f6" },
];

const TARGET = { owner: "acme", name: "app" };
const HEAD = "1".repeat(40);
const ROOT = "2".repeat(40);

test("the input digest hashes each file's path and git blob sha in byte order of the path, whatever order they arrive in", async () => {
  const files = FIXTURE.slice(0, 4);
  const lines = [
    ".devcontainer/devcontainer.json\0b2\n",
    "Cargo.lock\0d4\n",
    "crates/core/Cargo.toml\0c3\n",
    "package-lock.json\0a1\n",
  ].join("");
  assert.equal(await inputDigest(files), sha(lines));
  assert.equal(await inputDigest([...files].reverse()), sha(lines));
});

test("cache key globs match within a segment, across segments with **, and ! removes earlier matches", () => {
  const paths = (patterns: string[]) => keyFiles(FIXTURE, patterns).map((file) => file.path);
  assert.deepEqual(paths(["Cargo.*"]), ["Cargo.lock", "Cargo.toml"]);
  assert.deepEqual(paths(["**/Cargo.toml"]), ["Cargo.toml", "crates/core/Cargo.toml", "vendor/Cargo.toml"]);
  assert.deepEqual(paths(["**/Cargo.toml", "!vendor/**"]), ["Cargo.toml", "crates/core/Cargo.toml"]);
  assert.deepEqual(paths(["package-lock.jso?"]), ["package-lock.json"]);
  assert.deepEqual(paths(["*.lock"]), ["Cargo.lock"]);
});

const github =
  (commit: Response, tree: unknown): Fetch =>
  async (url) => {
    if (url.endsWith("/repos/acme/app/commits/trunk")) return commit;
    if (url.includes(`/git/trees/${ROOT}`)) return Response.json(tree);
    return Response.json({ message: "Not Found" }, { status: 404 });
  };

test("a branch tree lists every blob of the branch head", async () => {
  const fetcher = github(Response.json({ sha: HEAD, commit: { tree: { sha: ROOT } } }), {
    truncated: false,
    tree: [
      { path: "src", type: "tree", sha: "t1" },
      { path: "src/main.rs", type: "blob", sha: "b1" },
      { path: "Cargo.lock", type: "blob", sha: "b2" },
    ],
  });
  assert.deepEqual(await readBranchTree(fetcher, "https://api.github.com", TARGET, "token", "trunk"), {
    kind: "Read",
    headSha: HEAD,
    treeSha: ROOT,
    files: [
      { path: "src/main.rs", blobSha: "b1" },
      { path: "Cargo.lock", blobSha: "b2" },
    ],
  });
});

test("a missing branch and a truncated tree each read as their own outcome", async () => {
  const missing = github(Response.json({ message: "No commit found" }, { status: 422 }), {});
  assert.equal(
    (await readBranchTree(missing, "https://api.github.com", TARGET, "token", "trunk")).kind,
    "BranchNotFound",
  );
  const truncated = github(Response.json({ sha: HEAD, commit: { tree: { sha: ROOT } } }), {
    truncated: true,
    tree: [],
  });
  assert.equal((await readBranchTree(truncated, "https://api.github.com", TARGET, "token", "trunk")).kind, "Truncated");
});
