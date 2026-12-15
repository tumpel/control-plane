import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { deployedProtocolBreaks } from "./dashboard-protocol.mjs";

test("the checked-out pair rejects a removed required response field and split protocol packages", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "dashboard-protocol-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const controlPlane = join(directory, "control-plane");
  const dashboard = join(directory, "dashboard");
  const write = (root, path, value) => {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify(value));
  };
  const version = "2.0.0-rc.15";
  const packageUrl = (name, release) =>
    `https://github.com/tumpel/protocol/releases/download/v${release}/tumpel-${name}-${release}.tgz`;
  const openapiUrl = packageUrl("openapi", version);
  const schemasUrl = packageUrl("schemas", version);
  const pinnedSpec = {
    paths: {
      "/v1/prebuilds": {
        post: {
          responses: {
            201: {
              content: {
                "application/json": {
                  schema: { type: "object", required: ["provider"], properties: { provider: { type: "string" } } },
                },
              },
            },
          },
        },
      },
    },
  };
  const servedSpec = structuredClone(pinnedSpec);
  servedSpec.paths["/v1/prebuilds"].post.responses[201].content["application/json"].schema = {
    type: "object",
    properties: {},
  };
  write(dashboard, "packages/dashboard/package.json", {
    devDependencies: { "@tumpel/openapi": openapiUrl, "@tumpel/schemas": schemasUrl },
  });
  write(dashboard, "package-lock.json", {
    packages: {
      "node_modules/@tumpel/openapi": { version, resolved: openapiUrl, integrity: "sha512-openapi" },
      "node_modules/@tumpel/schemas": { version, resolved: schemasUrl, integrity: "sha512-schemas" },
    },
  });
  write(dashboard, "node_modules/@tumpel/openapi/package.json", { version });
  write(dashboard, "node_modules/@tumpel/schemas/package.json", { version });
  write(dashboard, "node_modules/@tumpel/openapi/openapi.json", pinnedSpec);
  write(controlPlane, "node_modules/@tumpel/openapi/package.json", { version: "2.0.0-rc.16" });
  write(controlPlane, "node_modules/@tumpel/openapi/openapi.json", servedSpec);

  assert.deepEqual(deployedProtocolBreaks(controlPlane, dashboard), {
    dashboard: version,
    served: "2.0.0-rc.16",
    breaks: ["POST /v1/prebuilds 201: provider removed"],
  });

  const oldVersion = "2.0.0-rc.14";
  const oldSchemasUrl = packageUrl("schemas", oldVersion);
  write(dashboard, "packages/dashboard/package.json", {
    devDependencies: { "@tumpel/openapi": openapiUrl, "@tumpel/schemas": oldSchemasUrl },
  });
  write(dashboard, "package-lock.json", {
    packages: {
      "node_modules/@tumpel/openapi": { version, resolved: openapiUrl, integrity: "sha512-openapi" },
      "node_modules/@tumpel/schemas": {
        version: oldVersion,
        resolved: oldSchemasUrl,
        integrity: "sha512-old-schemas",
      },
    },
  });
  write(dashboard, "node_modules/@tumpel/schemas/package.json", { version: oldVersion });
  assert.throws(() => deployedProtocolBreaks(controlPlane, dashboard), /pin both to one protocol release/);
});
