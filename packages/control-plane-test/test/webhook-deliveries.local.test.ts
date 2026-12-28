import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { after, test } from "node:test";
import { must } from "@tumpel/control-plane-seed/client";
import { startRun } from "@tumpel/control-plane-seed/run";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import { listenReceiver } from "./receiver.ts";

const run = await startRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

type Delivery = { body: string; signature: string };

test("a webhook endpoint receives the tenant's StartRefused event, signed with the tenant's webhook key", async () => {
  const { personas } = await seed(run, profile("persona"));
  const personaId = personas.agent?.personaId ?? "";
  const delivered = Promise.withResolvers<Delivery>();
  const origin = await listenReceiver(({ body, headers }) => {
    const event: { event?: string; personaId?: string } = JSON.parse(body.toString());
    if (event.event === "StartRefused" && event.personaId === personaId)
      delivered.resolve({ body: body.toString(), signature: String(headers["tumpel-signature"]) });
    return 204;
  });
  const endpoint = must(
    await run.api.POST("/v1/webhook-endpoints", {
      body: { url: `${origin}/${run.prefix}webhook`, events: ["StartRefused"] },
    }),
    "POST /v1/webhook-endpoints",
  );
  run.ledger.record("WebhookEndpoint", endpoint.webhookEndpointId);

  const refused = await run.api.POST("/v1/sessions", {
    body: { personaId, repository: "local-user/sandbox", model: "no-such-model", prompt: "refused" },
  });
  assert.equal(refused.data, undefined);
  const { body, signature } = await delivered.promise;
  const { publicKey } = must(await run.api.GET("/v1/webhook-signing-key"), "GET /v1/webhook-signing-key");
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });
  assert.equal(verify(null, Buffer.from(body), key, Buffer.from(signature, "base64url")), true);
  const event = JSON.parse(body);
  assert.deepEqual(
    { operation: event.operation, code: event.refusal.code, model: event.model },
    { operation: "Start", code: "ModelUnsupported", model: "no-such-model" },
  );
});
