import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestHarness, type TestHarness } from "wrangler";

const SUPERVISOR_API = "tumpel-supervisor-api-dev";
const CONTROL_PLANE = "tumpel-control-plane-dev";
let harness: TestHarness;

before(async () => {
  harness = createTestHarness({
    root: fileURLToPath(new URL("..", import.meta.url)),
    workers: [
      { configPath: "wrangler.jsonc", env: "dev" },
      {
        configPath: "../control-plane/wrangler.jsonc",
        env: "dev",
        vars: { DASHBOARD_ORIGIN: "http://dashboard.localhost" },
      },
      { configPath: "../clock/wrangler.jsonc", env: "dev" },
    ],
  });
  await harness.listen();
});

after(() => harness?.close());

test("the supervisor API gives the control plane's own answer, and only to a host's requests", async () => {
  const answersAt = async (worker: string, path: string) => {
    const response = await harness.getWorker(worker).fetch(path);
    return { status: response.status, body: await response.text() };
  };
  const release = await answersAt(SUPERVISOR_API, "/v1/releases/current");
  assert.deepEqual(release, await answersAt(CONTROL_PLANE, "/v1/releases/current"));
  assert.equal(JSON.parse(release.body).code, "NoRelease");

  assert.equal((await answersAt(CONTROL_PLANE, "/healthz")).status, 200);
  const refused = await answersAt(SUPERVISOR_API, "/healthz");
  assert.equal(refused.status, 404);
  assert.equal(JSON.parse(refused.body).code, "NotFound");
});
