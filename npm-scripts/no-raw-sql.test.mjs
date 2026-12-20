import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIOME = join(ROOT, "node_modules/.bin/biome");

test("the raw SQL plugin reports each prohibited form once", (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "no-raw-sql-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  const { plugins } = JSON.parse(readFileSync(join(ROOT, "biome.json"), "utf8"));
  const plugin = plugins.find(({ path }) => path.endsWith("/no-sql-exec.grit"));
  writeFileSync(
    join(workspace, "biome.json"),
    JSON.stringify({
      root: true,
      plugins: [{ ...plugin, path: resolve(ROOT, plugin.path) }],
      linter: { rules: { preset: "none" } },
    }),
  );

  const path = "packages/control-plane/src/fixture.ts";
  const source = readFileSync(join(ROOT, "npm-scripts/fixtures/no-raw-sql.txt"), "utf8");
  mkdirSync(join(workspace, dirname(path)), { recursive: true });
  writeFileSync(join(workspace, path), source);

  const { status, stdout, stderr, error } = spawnSync(BIOME, ["lint", "--reporter=json", path], {
    cwd: workspace,
    encoding: "utf8",
  });
  assert.ifError(error);
  assert.equal(status, 1, stderr);
  const { diagnostics } = JSON.parse(stdout);
  const lines = diagnostics.map(({ category, location }) => {
    assert.equal(category, "plugin");
    return source.slice(0, location.span[0]).split("\n").length;
  });
  assert.deepEqual(
    lines.sort((a, b) => a - b),
    [1, 2, 3, 4, 5, 6, 7, 8, 9],
  );
});
