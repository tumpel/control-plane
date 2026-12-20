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
  mkdirSync(join(workspace, dirname(path)), { recursive: true });

  const [prohibited, allowed] = readFileSync(join(ROOT, "npm-scripts/fixtures/no-raw-sql.txt"), "utf8")
    .trimEnd()
    .split("\n\n");
  for (const [samples, expectedStatus, expectedCategories] of [
    [prohibited, 1, ["plugin"]],
    [allowed, 0, []],
  ]) {
    for (const source of samples.split("\n")) {
      writeFileSync(join(workspace, path), `${source}\n`);
      const { status, stdout, stderr, error } = spawnSync(BIOME, ["lint", "--reporter=json", path], {
        cwd: workspace,
        encoding: "utf8",
      });
      assert.ifError(error);
      const { diagnostics } = JSON.parse(stdout);
      assert.deepEqual(
        diagnostics.map(({ category }) => category),
        expectedCategories,
        source,
      );
      assert.equal(status, expectedStatus, stderr || source);
    }
  }
});
