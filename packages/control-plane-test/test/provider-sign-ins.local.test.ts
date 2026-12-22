import assert from "node:assert/strict";
import { after, test } from "node:test";
import { must } from "@tumpel/control-plane-seed/client";
import { startRun } from "@tumpel/control-plane-seed/run";
import { profile, seed } from "@tumpel/control-plane-seed/seed";

const run = await startRun(import.meta.filename);
after(() => run.ledger.clear(run.api));
const { secretSets } = await seed(run, profile("provider-sign-ins"));

const keysOf = async (secretSetId: string) =>
  must(
    await run.api.GET("/v1/secret-sets/{secretSetId}", { params: { path: { secretSetId } } }),
    "GET /v1/secret-sets/{secretSetId}",
  ).keys.map(({ kind, name }) => ({ kind, name }));

test("an OpenRouter authorization spends the code OpenRouter sends back and stores the minted key", async () => {
  const secretSetId = secretSets.openrouter?.secretSetId ?? "";
  const started = must(
    await run.api.POST("/v1/openrouter-connection/authorize", { body: { secretSetId } }),
    "POST /v1/openrouter-connection/authorize",
  );
  if (started.status.state !== "AwaitingCallback") assert.fail(`the authorization starts ${started.status.state}`);
  const approved = await fetch(started.status.authorizeUrl, { redirect: "manual" });
  const callback = await fetch(approved.headers.get("location") ?? "", { redirect: "manual" });
  assert.equal(callback.status, 303);

  const read = must(
    await run.api.GET("/v1/openrouter-connection/authorizations/{openRouterAuthorizationId}", {
      params: { path: { openRouterAuthorizationId: started.openRouterAuthorizationId } },
    }),
    "GET /v1/openrouter-connection/authorizations/{openRouterAuthorizationId}",
  );
  assert.equal(read.status.state, "Completed");
  assert.deepEqual(await keysOf(secretSetId), [{ kind: "ApiKey", name: "OPENROUTER_API_KEY" }]);
});

test("a Mistral sign-in stays waiting until the person approves it, then stores the minted key", async () => {
  const secretSetId = secretSets.mistral?.secretSetId ?? "";
  const started = must(
    await run.api.POST("/v1/mistral-connection/sign-in", { body: { secretSetId } }),
    "POST /v1/mistral-connection/sign-in",
  );
  if (started.status.state !== "AwaitingSignIn") assert.fail(`the sign-in starts ${started.status.state}`);
  const read = async () =>
    must(
      await run.api.GET("/v1/mistral-connection/sign-ins/{mistralSignInId}", {
        params: { path: { mistralSignInId: started.mistralSignInId } },
      }),
      "GET /v1/mistral-connection/sign-ins/{mistralSignInId}",
    ).status.state;

  assert.equal(await read(), "AwaitingSignIn");
  assert.equal((await fetch(started.status.signInUrl)).status, 200);
  assert.equal(await read(), "Completed");
  assert.deepEqual(await keysOf(secretSetId), [{ kind: "ApiKey", name: "MISTRAL_API_KEY" }]);
});
