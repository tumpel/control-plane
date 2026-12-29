import assert from "node:assert/strict";
import { createECDH, createPublicKey, randomBytes, verify } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { after, test } from "node:test";
import { fromEnv, must } from "@tumpel/control-plane-seed/client";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import { startOwnTenantRun } from "./own-tenant.ts";
import { listenReceiver, type Received } from "./receiver.ts";
import { enrolTestHost } from "./test-host.ts";
import { completeTurn, finishTurn, goTurn, storeSnapshot } from "./turns.ts";

const REFUSALS = 1;

const run = await startOwnTenantRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

test("behind the supervisor API a turn's end wakes its listener, calls a webhook until it answers, and sends a push", async () => {
  const { personas } = await seed(run, profile("session"));
  const personaId = personas.agent?.personaId ?? "";
  must(
    await run.api.PATCH("/v1/personas/{personaId}", { params: { path: { personaId } }, body: { tumpelMcp: true } }),
    "PATCH /v1/personas/{personaId}",
  );
  const channel = (await enrolTestHost(run, "Open", "host", fromEnv("TUMPEL_SUPERVISOR_API_URL"))).dial();
  after(() => channel.close());
  await channel.welcome;

  const received = new EventEmitter();
  const calls: Received[] = [];
  let crewId = "";
  const origin = await listenReceiver((call) => {
    if (call.path === "/push") {
      received.emit("push", call);
      return 201;
    }
    if (JSON.parse(call.body.toString()).sessionId !== crewId) return 204;
    calls.push(call);
    if (calls.length <= REFUSALS) return 500;
    received.emit("webhook");
    return 204;
  });

  const start = async (prompt: string, tags: string[]): Promise<string> => {
    const { session } = must(
      await run.api.POST("/v1/sessions", {
        body: { personaId, repository: "ct-owner/sandbox", model: "haiku", prompt, tags },
      }),
      "POST /v1/sessions",
    );
    run.ledger.record("Session", session.sessionId);
    return session.sessionId;
  };
  const crewTag = `${run.prefix}crew`;
  const foremanId = await start("Lead", []);
  const lead = await goTurn(channel, foremanId);
  await finishTurn(lead, channel);
  must(
    await run.api.POST("/v1/subscriptions", {
      body: {
        sessionId: foremanId,
        prompt: "The plan",
        goal: "The crew is done",
        events: ["TurnCompleted"],
        crewTags: [crewTag],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    }),
    "POST /v1/subscriptions",
  );
  const { webhookEndpointId } = must(
    await run.api.POST("/v1/webhook-endpoints", { body: { url: `${origin}/webhook`, events: ["TurnCompleted"] } }),
    "POST /v1/webhook-endpoints",
  );
  run.ledger.record("WebhookEndpoint", webhookEndpointId);
  const device = createECDH("prime256v1");
  const p256dh = device.generateKeys().toString("base64url");
  const { pushSubscriptionId } = must(
    await run.api.POST("/v1/push-subscriptions", {
      body: {
        endpoint: `${origin}/push`,
        events: ["SessionAtRest"],
        keys: { p256dh, auth: randomBytes(16).toString("base64url") },
      },
    }),
    "POST /v1/push-subscriptions",
  );
  run.ledger.record("PushSubscription", pushSubscriptionId);
  const [pushed, taken] = [once(received, "push"), once(received, "webhook")];

  crewId = await start("Build", [crewTag]);
  const crewTurn = await goTurn(channel, crewId);
  await channel.next("TurnStart");
  await channel.next("TurnStart");
  await completeTurn(crewTurn, channel);
  await storeSnapshot(channel);

  assert.equal((await channel.next("TurnStart")).sessionId, foremanId);
  const wake = await goTurn(channel, foremanId, lead.boxId);
  assert.ok(wake.prompt.includes(crewTurn.turnId));

  const [push] = (await pushed) as [Received];
  assert.equal(push.headers["content-encoding"], "aes128gcm");
  assert.ok(push.body.length > 0);

  await finishTurn(wake, channel);
  await taken;
  assert.equal(calls.length, REFUSALS + 1);
  assert.equal(new Set(calls.map(({ headers }) => headers["tumpel-event-id"])).size, 1);
  const { publicKey } = must(await run.api.GET("/v1/webhook-signing-key"), "GET /v1/webhook-signing-key");
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });
  for (const { body, headers } of calls) {
    assert.equal(verify(null, body, key, Buffer.from(String(headers["tumpel-signature"]), "base64url")), true);
  }

  const { status } = must(await run.api.GET("/v1/push-subscriptions"), "GET /v1/push-subscriptions").items.find(
    (each) => each.pushSubscriptionId === pushSubscriptionId,
  ) ?? { status: null };
  assert.deepEqual(status, { delivery: "Delivering" });
});
