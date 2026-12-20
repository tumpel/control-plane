import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenRouterAuthorizationSchema, SecretSetSchema } from "@tumpel/schemas";
import { CALLBACK_BUDGET_SECONDS } from "../../src/openrouter-oauth.ts";
import { ScenarioServer } from "./harness/server.ts";
import { World } from "./harness/world.ts";

test("an authorization that completes or runs out of time preserves tenant rows written", async (t) => {
  const openRouter = await ScenarioServer.listen(async (request) => {
    assert.equal(`${request.method} ${new URL(request.url).pathname}`, "POST /api/v1/auth/keys");
    return Response.json({ key: "sk-or-v1-minted" });
  });
  const world = await World.open({ vars: { OPENROUTER_ORIGIN: openRouter.origin } });
  t.after(async () => {
    await world.close();
    await openRouter.close();
  });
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
  const read = (openRouterAuthorizationId: string) =>
    authorization(
      world.fetch(world.owner, "GET", `/v1/openrouter-connection/authorizations/${openRouterAuthorizationId}`),
    );
  const callbackPath = (authorizeUrl: string) =>
    new URL(new URL(authorizeUrl).searchParams.get("callback_url") ?? "").pathname;

  let before = world.tenantRowsWritten();
  const completing = await authorization(
    world.fetch(world.owner, "POST", "/v1/openrouter-connection/authorize", JSON.stringify({ secretSetId })),
  );
  assert.equal(world.tenantRowsWritten() - before, 4);
  assert.ok(completing.status.state === "AwaitingCallback");
  before = world.tenantRowsWritten();
  assert.equal((await read(completing.openRouterAuthorizationId)).status.state, "AwaitingCallback");
  assert.equal(world.tenantRowsWritten() - before, 0);
  before = world.tenantRowsWritten();
  const landed = await world.request(`${callbackPath(completing.status.authorizeUrl)}?code=approved`);
  assert.equal(landed.status, 303, await landed.clone().text());
  assert.equal(world.tenantRowsWritten() - before, 16);
  before = world.tenantRowsWritten();
  assert.equal((await read(completing.openRouterAuthorizationId)).status.state, "Completed");
  assert.equal(world.tenantRowsWritten() - before, 0);

  before = world.tenantRowsWritten();
  const expiring = await authorization(
    world.fetch(world.owner, "POST", "/v1/openrouter-connection/authorize", JSON.stringify({ secretSetId })),
  );
  assert.equal(world.tenantRowsWritten() - before, 4);
  assert.ok(expiring.status.state === "AwaitingCallback");
  await world.tick(CALLBACK_BUDGET_SECONDS * 1000);
  before = world.tenantRowsWritten();
  const timedOut = await read(expiring.openRouterAuthorizationId);
  assert.equal(timedOut.status.state === "Failed" && timedOut.status.reason, "AuthorizationTimedOut");
  assert.equal(world.tenantRowsWritten() - before, 5);
  before = world.tenantRowsWritten();
  const late = await world.request(callbackPath(expiring.status.authorizeUrl));
  assert.equal(late.status, 303, await late.clone().text());
  assert.equal(world.tenantRowsWritten() - before, 0);
});
