import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenRouterAuthorizationSchema, SecretSetSchema } from "@tumpel/schemas";
import { CALLBACK_BUDGET_SECONDS } from "../../src/openrouter-oauth.ts";
import { World } from "./harness/world.ts";

test("an authorization that fails on its callback or runs out of time preserves tenant rows written", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({ name: "router", secrets: [] }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const { secretSetId } = SecretSetSchema.parse(await created.json());
  const authorization = async (response: Promise<Response>) => {
    const answered = await response;
    assert.equal(answered.status, 200, await answered.clone().text());
    return OpenRouterAuthorizationSchema.parse(await answered.json());
  };
  const start = async () => {
    const before = world.tenantRowsWritten();
    const started = await authorization(
      world.fetch(world.owner, "POST", "/v1/openrouter-connection/authorize", JSON.stringify({ secretSetId })),
    );
    assert.equal(world.tenantRowsWritten() - before, 4);
    assert.ok(started.status.state === "AwaitingCallback");
    return { id: started.openRouterAuthorizationId, authorizeUrl: started.status.authorizeUrl };
  };
  const read = (openRouterAuthorizationId: string) =>
    authorization(
      world.fetch(world.owner, "GET", `/v1/openrouter-connection/authorizations/${openRouterAuthorizationId}`),
    );
  const callback = async (authorizeUrl: string) => {
    const callbackUrl = new URL(new URL(authorizeUrl).searchParams.get("callback_url") ?? "");
    const answered = await world.request(callbackUrl.pathname);
    assert.equal(answered.status, 303, await answered.clone().text());
  };

  const declined = await start();
  let before = world.tenantRowsWritten();
  assert.equal((await read(declined.id)).status.state, "AwaitingCallback");
  assert.equal(world.tenantRowsWritten() - before, 0);
  before = world.tenantRowsWritten();
  await callback(declined.authorizeUrl);
  assert.equal(world.tenantRowsWritten() - before, 5);
  before = world.tenantRowsWritten();
  const notConnected = await read(declined.id);
  assert.equal(notConnected.status.state === "Failed" && notConnected.status.reason, "NotConnected");
  assert.equal(world.tenantRowsWritten() - before, 0);

  const expiring = await start();
  await world.tick(CALLBACK_BUDGET_SECONDS * 1000);
  before = world.tenantRowsWritten();
  const timedOut = await read(expiring.id);
  assert.equal(timedOut.status.state === "Failed" && timedOut.status.reason, "AuthorizationTimedOut");
  assert.equal(world.tenantRowsWritten() - before, 5);
  before = world.tenantRowsWritten();
  await callback(expiring.authorizeUrl);
  assert.equal(world.tenantRowsWritten() - before, 0);
});
