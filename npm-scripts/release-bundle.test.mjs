import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeWorkerConfig } from "./release-bundle.mjs";

test("the packaged Worker uses local assets and keeps its environment bindings", (t) => {
  const root = mkdtempSync(join(tmpdir(), "release-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const target = join(root, "bundle");
  mkdirSync(source);
  mkdirSync(target);
  mkdirSync(join(root, "public"));
  writeFileSync(join(root, "public/index.html"), "<h1>Dashboard</h1>");
  const config = join(source, "wrangler.jsonc");
  writeFileSync(
    config,
    `{
      "name": "dashboard",
      "main": "worker.ts",
      "assets": { "directory": "../public", "binding": "ASSETS" },
      "env": { "dev": { "vars": { "STAGE": "dev" } } },
    }`,
  );

  writeWorkerConfig(config, target);
  rmSync(source, { recursive: true });
  rmSync(join(root, "public"), { recursive: true });

  assert.deepEqual(JSON.parse(readFileSync(join(target, "wrangler.jsonc"), "utf8")), {
    name: "dashboard",
    main: "dist/worker.js",
    assets: { directory: "assets", binding: "ASSETS" },
    env: { dev: { vars: { STAGE: "dev" } } },
    base_dir: "dist",
    no_bundle: true,
    find_additional_modules: true,
  });
  assert.equal(readFileSync(join(target, "assets/index.html"), "utf8"), "<h1>Dashboard</h1>");
});
