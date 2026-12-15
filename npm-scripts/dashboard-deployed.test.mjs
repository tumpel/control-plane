import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { deployedDashboard, verifiedProtocolArchive } from "./dashboard-protocol.mjs";

test("the deployed dashboard check reads its source pin and locked protocol bytes", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "dashboard-protocol-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const pack = (root, files) => {
    for (const [name, value] of Object.entries(files)) {
      const path = join(directory, root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(value));
    }
    const archive = join(directory, `${root}.tgz`);
    execFileSync("tar", ["-czf", archive, "-C", directory, root]);
    return readFileSync(archive);
  };
  const sha = "a".repeat(40);
  const version = "2.0.0-rc.15";
  const url = `https://github.com/tumpel/protocol/releases/download/v${version}/tumpel-openapi-${version}.tgz`;
  const spec = { openapi: "3.0.0", paths: {}, components: { schemas: { Pinned: { type: "string" } } } };
  const protocol = pack("package", {
    "package.json": { name: "@tumpel/openapi", version },
    "openapi.json": spec,
  });
  const integrity = `sha512-${createHash("sha512").update(protocol).digest("base64")}`;
  const source = pack(`dashboard-${sha}`, {
    "packages/dashboard/package.json": { devDependencies: { "@tumpel/openapi": url } },
    "package-lock.json": {
      packages: { "node_modules/@tumpel/openapi": { version, resolved: url, integrity } },
    },
  });
  const pinsUrl = "https://raw.githubusercontent.com/tumpel/deploy/main/release-pins.json";
  const sourceUrl = `https://github.com/tumpel/dashboard/archive/${sha}.tar.gz`;
  const requests = [];
  const dashboard = await deployedDashboard(async (requested) => {
    requests.push(requested);
    if (requested === pinsUrl) return Response.json({ dashboard: sha });
    if (requested === sourceUrl) return new Response(source);
    if (requested === url) return new Response(protocol);
    return new Response("not found", { status: 404 });
  });
  assert.deepEqual(dashboard, { sha, version, spec });
  assert.deepEqual(requests, [pinsUrl, sourceUrl, url]);
});

test("the deployed dashboard lock rejects changed protocol bytes", () => {
  const url = "https://github.com/tumpel/protocol/releases/download/v1.0.0/tumpel-openapi-1.0.0.tgz";
  const integrity = `sha512-${createHash("sha512").update("published bytes").digest("base64")}`;
  assert.throws(
    () => verifiedProtocolArchive(Buffer.from("changed bytes"), { version: "1.0.0", resolved: url, integrity }),
    /differs from the dashboard lock/,
  );
});
