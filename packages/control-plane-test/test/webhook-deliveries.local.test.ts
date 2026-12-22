import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { after, test } from "node:test";
import { fromEnv, must } from "@tumpel/control-plane-seed/client";
import { startRun } from "@tumpel/control-plane-seed/run";
import { profile, seed } from "@tumpel/control-plane-seed/seed";

const run = await startRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

type Delivery = { body: string; signature: string };

test("a webhook endpoint receives the tenant's StartRefused event, signed with the tenant's webhook key", async () => {
  const { personas } = await seed(run, profile("persona"));
  const personaId = personas.agent?.personaId ?? "";
  const delivered = Promise.withResolvers<Delivery>();
  const receiver = createServer(
    { cert: readFileSync(fromEnv("TUMPEL_RECEIVER_CERT")), key: readFileSync(fromEnv("TUMPEL_RECEIVER_KEY")) },
    async (incoming, outgoing) => {
      const body = await text(incoming);
      outgoing.writeHead(204).end();
      const event: { event?: string; personaId?: string } = JSON.parse(body);
      if (event.event !== "StartRefused" || event.personaId !== personaId) return;
      delivered.resolve({ body, signature: String(incoming.headers["tumpel-signature"]) });
    },
  );
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  after(() => receiver.close());
  const { port } = receiver.address() as AddressInfo;
  const endpoint = must(
    await run.api.POST("/v1/webhook-endpoints", {
      body: { url: `https://127.0.0.1:${port}/${run.prefix}webhook`, events: ["StartRefused"] },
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
