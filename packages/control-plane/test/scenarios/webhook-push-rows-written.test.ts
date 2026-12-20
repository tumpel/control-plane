import assert from "node:assert/strict";
import { createServer } from "node:https";
import { test } from "node:test";
import { PushSubscriptionSchema, WebhookEndpointSchema } from "@tumpel/schemas";
import { z } from "zod";
import { PUSH_CERT, PushService, TLS_KEY } from "./harness/push.ts";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";

const EndpointSchema = z.object({ endpoint: WebhookEndpointSchema });
const PushListSchema = z.object({ subscriptions: PushSubscriptionSchema.array() });

test("a webhook endpoint that fails one delivery and takes the next, and a push that reaches one device and retires another, write main's tenant rows", async (t) => {
  const pushes = await PushService.listen(({ name }) => (name === "retired" ? 410 : 201));
  const hookAnswers = [500, 204, 204];
  const hookEvents: string[] = [];
  const hooks = createServer({ key: TLS_KEY, cert: PUSH_CERT }, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    hookEvents.push(JSON.parse(Buffer.concat(chunks).toString()).event);
    response.writeHead(hookAnswers.shift() ?? 500);
    response.end();
  });
  await new Promise<void>((resolve) => hooks.listen(0, "127.0.0.1", resolve));
  const hookAddress = hooks.address();
  assert.ok(hookAddress !== null && typeof hookAddress !== "string");
  const world = await World.open();
  t.after(async () => {
    await world.close();
    await pushes.close();
    hooks.close();
  });
  const host = await world.hostOnline("host-1");
  host.quiet();
  const session = await world.startSession({ prompt: "watch the release", tags: ["role:foreman"] });
  const subscription = await world.subscribe(session, {
    prompt: "handle release events",
    goal: "the release is finished",
    events: ["TurnCompleted"],
    crewTags: [],
  });
  const written: Record<string, number> = {};
  const measure = async <T>(step: string, run: () => Promise<T>): Promise<T> => {
    const before = world.tenantRowsWritten();
    const result = await run();
    written[step] = world.tenantRowsWritten() - before;
    return result;
  };
  const readEndpoint = async (webhookEndpointId: string) =>
    EndpointSchema.parse(await world.call("getWebhookEndpoint", { tenantId: TENANT_ID, webhookEndpointId })).endpoint;

  const { endpoint } = EndpointSchema.parse(
    await measure("create a webhook endpoint for two events", () =>
      world.call("createWebhookEndpoint", {
        tenantId: TENANT_ID,
        endpoint: {
          url: `https://127.0.0.1:${hookAddress.port}/tumpel`,
          events: ["SubscriptionEnded", "SubscriptionPaused"],
        },
        now: Date.now(),
      }),
    ),
  );
  await measure("read the webhook endpoint and the list", async () => {
    assert.deepEqual(await readEndpoint(endpoint.webhookEndpointId), endpoint);
    const { endpoints } = z
      .object({ endpoints: WebhookEndpointSchema.array() })
      .parse(await world.call("listWebhookEndpoints", { tenantId: TENANT_ID }));
    assert.deepEqual(endpoints, [endpoint]);
  });
  assert.deepEqual(endpoint.events, ["SubscriptionEnded", "SubscriptionPaused"]);
  assert.deepEqual(endpoint.status, { delivery: "Delivering" });

  const owner = await pushes.device("owner");
  const registerOwner = (principalId: string) =>
    world.call("createPushSubscription", {
      tenantId: TENANT_ID,
      principalId,
      subscription: { ...owner, events: ["TurnCompleted"] },
      now: Date.now(),
    });
  await measure("register the owner's device", () => registerOwner(PRINCIPAL_ID));
  await measure("register the owner's device again unchanged", () => registerOwner(PRINCIPAL_ID));
  const retiredDevice = await pushes.device("retired");
  await measure("register a device the push service retires", () =>
    world.call("createPushSubscription", {
      tenantId: TENANT_ID,
      principalId: PRINCIPAL_ID,
      subscription: { ...retiredDevice, events: ["TurnCompleted"] },
      now: Date.now(),
    }),
  );
  await measure("list the owner's devices", async () => {
    const { subscriptions } = PushListSchema.parse(
      await world.call("listPushSubscriptions", { tenantId: TENANT_ID, principalId: PRINCIPAL_ID }),
    );
    assert.equal(subscriptions.length, 2);
  });

  await measure("pause the subscription, push to both devices and fail the webhook delivery", () =>
    world.call("pauseSubscription", {
      tenantId: TENANT_ID,
      subscriptionId: subscription.subscriptionId,
      message: "Choose one:\n1. Ship now\n2. Wait for review",
      now: Date.now(),
    }),
  );
  assert.deepEqual(pushes.received.map(({ name }) => name).sort(), ["owner", "retired"]);
  const { subscriptions } = PushListSchema.parse(
    await world.call("listPushSubscriptions", { tenantId: TENANT_ID, principalId: PRINCIPAL_ID }),
  );
  assert.deepEqual(subscriptions.map(({ status }) => status.delivery).sort(), ["Delivering", "Failed"]);
  assert.deepEqual(hookEvents, ["SubscriptionPaused"]);
  assert.equal((await readEndpoint(endpoint.webhookEndpointId)).status.delivery, "Failing");

  await measure("end the subscription, push to the owner and deliver both webhook events", () =>
    world.call("completeSubscription", {
      tenantId: TENANT_ID,
      subscriptionId: subscription.subscriptionId,
      now: Date.now(),
    }),
  );
  assert.deepEqual(hookEvents, ["SubscriptionPaused", "SubscriptionPaused", "SubscriptionEnded"]);
  assert.deepEqual((await readEndpoint(endpoint.webhookEndpointId)).status, { delivery: "Delivering" });

  await measure("move the owner's device to another principal", () => registerOwner("principal-other"));
  const [retired] = subscriptions.filter(({ status }) => status.delivery === "Failed");
  assert.ok(retired);
  await measure("delete the retired device", () =>
    world.call("deletePushSubscription", {
      tenantId: TENANT_ID,
      principalId: PRINCIPAL_ID,
      pushSubscriptionId: retired.pushSubscriptionId,
    }),
  );
  await measure("delete the webhook endpoint", () =>
    world.call("deleteWebhookEndpoint", { tenantId: TENANT_ID, webhookEndpointId: endpoint.webhookEndpointId }),
  );
  await measure("mark the deleted webhook endpoint failing", () =>
    world.call("setWebhookEndpointStatus", {
      tenantId: TENANT_ID,
      webhookEndpointId: endpoint.webhookEndpointId,
      status: { delivery: "Failing", detail: "HTTP 500", failingSince: new Date().toISOString() },
    }),
  );

  assert.deepEqual(written, {
    "create a webhook endpoint for two events": 6,
    "read the webhook endpoint and the list": 0,
    "register the owner's device": 10,
    "register the owner's device again unchanged": 14,
    "register a device the push service retires": 10,
    "list the owner's devices": 0,
    "pause the subscription, push to both devices and fail the webhook delivery": 33,
    "end the subscription, push to the owner and deliver both webhook events": 23,
    "move the owner's device to another principal": 14,
    "delete the retired device": 9,
    "delete the webhook endpoint": 4,
    "mark the deleted webhook endpoint failing": 0,
  });
});
