import assert from "node:assert/strict";
import { test } from "node:test";
import { PushSubscriptionSchema } from "@tumpel/schemas";
import { z } from "zod";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";

test("pause and end events reach every owner device without manual event selection", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "watch the release", tags: ["role:foreman"] });
  const subscription = await world.subscribe(session, {
    prompt: "handle release events",
    goal: "the release is finished",
    events: ["TurnCompleted"],
    crewTags: [],
  });
  await world.call("createSubscription", {
    tenantId: TENANT_ID,
    now: Date.now(),
    subscription: {
      sessionId: session.sessionId,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      prompt: "handle release events",
      goal: "the release is finished",
      events: ["TurnCompleted"],
      crewTags: [],
    },
  });
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const keys = {
    p256dh: Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url"),
    auth: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url"),
  };
  const register = (principalId: string, name: string, events: string[]) =>
    world.call("createPushSubscription", {
      tenantId: TENANT_ID,
      principalId,
      subscription: { endpoint: `https://push.scenario.test/${name}`, keys, events },
      now: Date.now(),
    });
  await register(PRINCIPAL_ID, "owner-a", ["TurnCompleted"]);
  await register(PRINCIPAL_ID, "owner-b", ["TurnCompleted"]);
  await register("principal-other", "other", ["SubscriptionPaused", "SubscriptionEnded"]);
  const listed = z
    .object({ subscriptions: PushSubscriptionSchema.array() })
    .parse(await world.call("listPushSubscriptions", { tenantId: TENANT_ID, principalId: PRINCIPAL_ID }));
  assert.equal(listed.subscriptions.length, 2);
  for (const each of listed.subscriptions) {
    assert.deepEqual(each.events, ["SubscriptionEnded", "SubscriptionPaused", "TurnCompleted"]);
  }

  const posts: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    posts.push(input instanceof Request ? input.url : String(input));
    return new Response(null, { status: 201 });
  });
  await world.call("pauseSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    message: "Choose one:\n1. Ship now\n2. Wait for review",
    now: Date.now(),
  });
  assert.deepEqual(posts.sort(), ["https://push.scenario.test/owner-a", "https://push.scenario.test/owner-b"]);

  posts.length = 0;
  await world.call("completeSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    now: Date.now(),
  });
  assert.deepEqual(posts.sort(), ["https://push.scenario.test/owner-a", "https://push.scenario.test/owner-b"]);

  posts.length = 0;
  await world.tick(60_001);
  await world.call("listSubscriptions", { tenantId: TENANT_ID, filter: {} });
  assert.deepEqual(posts.sort(), ["https://push.scenario.test/owner-a", "https://push.scenario.test/owner-b"]);
});
