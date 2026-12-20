import assert from "node:assert/strict";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { PushSubscriptionSchema, WebhookEndpointSchema } from "@tumpel/schemas";
import { z } from "zod";
import { PUSH_CERT, PUSH_KEY, PushService } from "./harness/push.ts";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";

const EndpointSchema = z.object({ endpoint: WebhookEndpointSchema });
const PushListSchema = z.object({ subscriptions: PushSubscriptionSchema.array() });

test("two webhook endpoints, one failing then recovering, and a pause push that reaches one device and retires another write main's tenant rows", async (t) => {
  const pushes = await PushService.listen(({ name }) => (name === "retired" ? 410 : 201));
  const answers: Record<string, number> = { delivered: 204, failing: 500 };
  const hooks: string[] = [];
  const receiver = createServer({ key: PUSH_KEY, cert: PUSH_CERT }, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const name = (request.url ?? "").slice(1);
    hooks.push(`${name} ${z.object({ event: z.string() }).parse(JSON.parse(Buffer.concat(chunks).toString())).event}`);
    response.writeHead(answers[name] ?? 404);
    response.end();
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  const world = await World.open();
  t.after(async () => {
    await world.close();
    await pushes.close();
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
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
  const origin = `https://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  const getEndpoint = async (webhookEndpointId: string) =>
    EndpointSchema.parse(await world.call("getWebhookEndpoint", { tenantId: TENANT_ID, webhookEndpointId })).endpoint;
  const pause = () =>
    world.call("pauseSubscription", {
      tenantId: TENANT_ID,
      subscriptionId: subscription.subscriptionId,
      message: "Choose one:\n1. Ship now\n2. Wait for review",
      now: Date.now(),
    });
  const resume = () =>
    world.call("resumeSubscription", {
      tenantId: TENANT_ID,
      subscriptionId: subscription.subscriptionId,
      now: Date.now(),
    });

  const { endpoint: delivered } = EndpointSchema.parse(
    await measure("create a webhook endpoint for two events", () =>
      world.call("createWebhookEndpoint", {
        tenantId: TENANT_ID,
        endpoint: { url: `${origin}/delivered`, events: ["TurnCompleted", "SubscriptionPaused"] },
        now: Date.now(),
      }),
    ),
  );
  const { endpoint: failing } = EndpointSchema.parse(
    await measure("create a webhook endpoint for one event", () =>
      world.call("createWebhookEndpoint", {
        tenantId: TENANT_ID,
        endpoint: { url: `${origin}/failing`, events: ["SubscriptionPaused"] },
        now: Date.now(),
      }),
    ),
  );
  await measure("read a webhook endpoint and the list", async () => {
    assert.deepEqual(await getEndpoint(delivered.webhookEndpointId), delivered);
    const { endpoints } = z
      .object({ endpoints: WebhookEndpointSchema.array() })
      .parse(await world.call("listWebhookEndpoints", { tenantId: TENANT_ID }));
    const byId = (a: { webhookEndpointId: string }, b: { webhookEndpointId: string }) =>
      a.webhookEndpointId.localeCompare(b.webhookEndpointId);
    assert.deepEqual(endpoints.sort(byId), [delivered, failing].sort(byId));
  });
  assert.deepEqual(delivered.events, ["SubscriptionPaused", "TurnCompleted"]);
  assert.deepEqual(delivered.status, { delivery: "Delivering" });

  await measure("pause the subscription; one endpoint takes the event and one fails", pause);
  assert.deepEqual(hooks.sort(), ["delivered SubscriptionPaused", "failing SubscriptionPaused"]);
  assert.deepEqual((await getEndpoint(delivered.webhookEndpointId)).status, { delivery: "Delivering" });
  const failed = (await getEndpoint(failing.webhookEndpointId)).status;
  assert.ok(failed.delivery === "Failing");
  assert.equal(failed.detail, "HTTP 500");
  await resume();
  answers.failing = 204;
  await measure("pause again; the failing endpoint takes both events and recovers", pause);
  assert.deepEqual(hooks.sort(), [
    "delivered SubscriptionPaused",
    "delivered SubscriptionPaused",
    "failing SubscriptionPaused",
    "failing SubscriptionPaused",
    "failing SubscriptionPaused",
  ]);
  assert.deepEqual((await getEndpoint(failing.webhookEndpointId)).status, { delivery: "Delivering" });
  await resume();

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

  await measure("pause the subscription, push to both devices and deliver to both endpoints", pause);
  assert.deepEqual(pushes.received.map(({ name }) => name).sort(), ["owner", "retired"]);
  assert.equal(hooks.length, 7);
  const { subscriptions } = PushListSchema.parse(
    await world.call("listPushSubscriptions", { tenantId: TENANT_ID, principalId: PRINCIPAL_ID }),
  );
  assert.deepEqual(subscriptions.map(({ status }) => status.delivery).sort(), ["Delivering", "Failed"]);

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
  await measure("delete both webhook endpoints", async () => {
    for (const { webhookEndpointId } of [delivered, failing]) {
      await world.call("deleteWebhookEndpoint", { tenantId: TENANT_ID, webhookEndpointId });
    }
  });

  assert.deepEqual(written, {
    "create a webhook endpoint for two events": 0,
    "create a webhook endpoint for one event": 0,
    "read a webhook endpoint and the list": 0,
    "pause the subscription; one endpoint takes the event and one fails": 0,
    "pause again; the failing endpoint takes both events and recovers": 0,
    "register the owner's device": 0,
    "register the owner's device again unchanged": 0,
    "register a device the push service retires": 0,
    "list the owner's devices": 0,
    "pause the subscription, push to both devices and deliver to both endpoints": 0,
    "move the owner's device to another principal": 0,
    "delete the retired device": 0,
    "delete both webhook endpoints": 0,
  });
});
