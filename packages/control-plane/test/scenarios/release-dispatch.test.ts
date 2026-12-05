import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import { ProblemSchema } from "@tumpel/schemas";
import { INSTALLATION_ID, storeApp } from "./harness/github.ts";
import { World } from "./harness/world.ts";

const WEBHOOK_SECRET = "sessions-webhook-secret";
const SHA = "3".repeat(40);

const workflowRun = (event: string) => ({
  action: "completed",
  installation: { id: INSTALLATION_ID },
  repository: { full_name: "tumpel/control-plane", html_url: "https://github.com/tumpel/control-plane" },
  workflow_run: { name: "checks", event, conclusion: "success", head_branch: "main", head_sha: SHA },
});

const deliver = (world: World, payload: Record<string, unknown>) => {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
  return world.request("/github/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "workflow_run",
      "x-github-delivery": randomUUID(),
      "x-hub-signature-256": `sha256=${signature}`,
    },
    body,
  });
};

const opened = async (t: TestContext): Promise<World> => {
  const world = await World.open();
  t.after(() => world.close());
  await storeApp(world.db, "tumpel");
  return world;
};

test("a successful checks run on main dispatches component-released to the deploy repository", async (t) => {
  const world = await opened(t);
  const response = await deliver(world, workflowRun("push"));
  assert.equal(response.status, 204, await response.clone().text());
  assert.deepEqual(world.github.tokenRequests, [{ repositories: ["deploy"], permissions: { contents: "write" } }]);
  assert.deepEqual(world.github.dispatches, [
    { event_type: "component-released", client_payload: { repo: "tumpel/control-plane", sha: SHA } },
  ]);
});

test("a checks run for a pull request dispatches nothing", async (t) => {
  const world = await opened(t);
  const response = await deliver(world, workflowRun("pull_request"));
  assert.equal(response.status, 204);
  assert.deepEqual(world.github.tokenRequests, []);
  assert.deepEqual(world.github.dispatches, []);
});

test("a refused dispatch answers 502 with GitHub's status and the fix", async (t) => {
  const world = await opened(t);
  world.github.dispatchStatus = 422;
  const response = await deliver(world, workflowRun("push"));
  assert.equal(response.status, 502);
  const refused = ProblemSchema.parse(await response.json());
  assert.match(refused.detail, /422: Unexpected inputs provided/);
  assert.match(refused.fix, /Redeliver/);
});
