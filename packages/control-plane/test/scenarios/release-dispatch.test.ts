import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { ProblemSchema } from "@tumpel/schemas";
import { newId } from "../../src/id.ts";
import { INSTALLATION_ID, storeApp } from "./harness/github.ts";
import { World } from "./harness/world.ts";

const WEBHOOK_SECRET = "sessions-webhook-secret";
const SHA = "3".repeat(40);

const deliver = (world: World, payload: Record<string, unknown>) => {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
  return world.request("/github/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "workflow_run",
      "x-github-delivery": newId(),
      "x-hub-signature-256": `sha256=${signature}`,
    },
    body,
  });
};

test("a successful checks run on main dispatches component-released to the deploy repository", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await storeApp(world.db, "tumpel");
  const response = await deliver(world, {
    action: "completed",
    installation: { id: INSTALLATION_ID },
    repository: { full_name: "tumpel/control-plane" },
    workflow_run: { name: "checks", event: "push", conclusion: "success", head_branch: "main", head_sha: SHA },
  });
  assert.equal(response.status, 204, await response.clone().text());
  assert.deepEqual(world.github.tokenRequests, [{ repositories: ["deploy"], permissions: { contents: "write" } }]);
  assert.deepEqual(world.github.dispatches, [
    { event_type: "component-released", client_payload: { repo: "tumpel/control-plane", sha: SHA } },
  ]);
});

test("a successful checks run on dashboard main dispatches component-released to the deploy repository", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await storeApp(world.db, "tumpel");
  const response = await deliver(world, {
    action: "completed",
    installation: { id: INSTALLATION_ID },
    repository: { full_name: "tumpel/dashboard" },
    workflow_run: { name: "checks", event: "push", conclusion: "success", head_branch: "main", head_sha: SHA },
  });
  assert.equal(response.status, 204, await response.clone().text());
  assert.deepEqual(world.github.dispatches, [
    { event_type: "component-released", client_payload: { repo: "tumpel/dashboard", sha: SHA } },
  ]);
});

test("a checks run for a pull request dispatches nothing", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await storeApp(world.db, "tumpel");
  const response = await deliver(world, {
    action: "completed",
    installation: { id: INSTALLATION_ID },
    repository: { full_name: "tumpel/control-plane" },
    workflow_run: { name: "checks", event: "pull_request", conclusion: "success", head_branch: "main", head_sha: SHA },
  });
  assert.equal(response.status, 204);
  assert.deepEqual(world.github.tokenRequests, []);
  assert.deepEqual(world.github.dispatches, []);
});

test("a run without a name in another repository answers 204", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await storeApp(world.db, "tumpel");
  const response = await deliver(world, {
    action: "completed",
    installation: { id: INSTALLATION_ID },
    repository: { full_name: "acme/app" },
    workflow_run: { name: null, event: "push", conclusion: "success", head_branch: "main", head_sha: SHA },
  });
  assert.equal(response.status, 204, await response.clone().text());
});

test("a refused dispatch answers 502 with GitHub's status and the fix", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await storeApp(world.db, "tumpel");
  world.github.answerDispatch = (response) =>
    void response
      .writeHead(422, { "content-type": "application/json" })
      .end(JSON.stringify({ message: "Unexpected inputs provided" }));
  const response = await deliver(world, {
    action: "completed",
    installation: { id: INSTALLATION_ID },
    repository: { full_name: "tumpel/control-plane" },
    workflow_run: { name: "checks", event: "push", conclusion: "success", head_branch: "main", head_sha: SHA },
  });
  assert.equal(response.status, 502);
  const refused = ProblemSchema.parse(await response.json());
  assert.match(refused.detail, /422: Unexpected inputs provided/);
  assert.match(refused.fix, /Redeliver/);
});

test("an error answer whose body breaks off answers 502 with GitHub's status", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await storeApp(world.db, "tumpel");
  world.github.answerDispatch = (response) => {
    response.writeHead(500, { "content-length": "100" });
    response.write("{", () => response.destroy());
  };
  const response = await deliver(world, {
    action: "completed",
    installation: { id: INSTALLATION_ID },
    repository: { full_name: "tumpel/control-plane" },
    workflow_run: { name: "checks", event: "push", conclusion: "success", head_branch: "main", head_sha: SHA },
  });
  assert.equal(response.status, 502);
  assert.match(ProblemSchema.parse(await response.json()).detail, /with 500, and the body broke off/);
});

test("a token request that never answers fails the delivery inside GitHub's webhook limit", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await storeApp(world.db, "tumpel");
  world.github.beforeInstallationToken = () => new Promise(() => undefined);
  const started = performance.now();
  const response = await deliver(world, {
    action: "completed",
    installation: { id: INSTALLATION_ID },
    repository: { full_name: "tumpel/control-plane" },
    workflow_run: { name: "checks", event: "push", conclusion: "success", head_branch: "main", head_sha: SHA },
  });
  assert.equal(response.status, 502);
  assert.ok(performance.now() - started < 10_000);
});
