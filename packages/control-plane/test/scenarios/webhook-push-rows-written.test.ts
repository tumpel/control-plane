import assert from "node:assert/strict";
import { test } from "node:test";
import { PushSubscriptionSchema, WebhookEndpointSchema } from "@tumpel/schemas";
import { z } from "zod";
import { PushService } from "./harness/push.ts";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";

const EndpointSchema = z.object({ endpoint: WebhookEndpointSchema });
const PushListSchema = z.object({ subscriptions: PushSubscriptionSchema.array() });

test("a webhook endpoint's life and a pause push that reaches one device and retires another write main's tenant rows", async (t) => {
  const pushes = await PushService.listen(({ name }) => (name === "retired" ? 410 : 201));
  const world = await World.open();
  t.after(async () => {
    await world.close();
    await pushes.close();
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
  const setStatus = (webhookEndpointId: string, status: unknown) =>
    world.call("setWebhookEndpointStatus", { tenantId: TENANT_ID, webhookEndpointId, status });
  const failing = { delivery: "Failing", detail: "HTTP 500", failingSince: new Date().toISOString() };

  const { endpoint } = EndpointSchema.parse(
    await measure("create a webhook endpoint for two events", () =>
      world.call("createWebhookEndpoint", {
        tenantId: TENANT_ID,
        endpoint: { url: "https://hooks.example.com/tumpel", events: ["TurnCompleted", "SubscriptionPaused"] },
        now: Date.now(),
      }),
    ),
  );
  await measure("read the webhook endpoint and the list", async () => {
    const { endpoint: got } = EndpointSchema.parse(
      await world.call("getWebhookEndpoint", { tenantId: TENANT_ID, webhookEndpointId: endpoint.webhookEndpointId }),
    );
    assert.deepEqual(got, endpoint);
    const { endpoints } = z
      .object({ endpoints: WebhookEndpointSchema.array() })
      .parse(await world.call("listWebhookEndpoints", { tenantId: TENANT_ID }));
    assert.deepEqual(endpoints, [endpoint]);
  });
  assert.deepEqual(endpoint.events, ["SubscriptionPaused", "TurnCompleted"]);
  assert.deepEqual(endpoint.status, { delivery: "Delivering" });
  await measure("mark the webhook endpoint failing", () => setStatus(endpoint.webhookEndpointId, failing));
  await measure("mark the webhook endpoint failing again", () => setStatus(endpoint.webhookEndpointId, failing));
  const { endpoint: failed } = EndpointSchema.parse(
    await world.call("getWebhookEndpoint", { tenantId: TENANT_ID, webhookEndpointId: endpoint.webhookEndpointId }),
  );
  assert.deepEqual(failed.status, failing);
  await measure("mark the webhook endpoint delivering", () =>
    setStatus(endpoint.webhookEndpointId, { delivery: "Delivering" }),
  );

  const register = async (principalId: string, name: string) =>
    world.call("createPushSubscription", {
      tenantId: TENANT_ID,
      principalId,
      subscription: { ...(await pushes.device(name)), events: ["TurnCompleted"] },
      now: Date.now(),
    });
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
  await measure("register a device the push service retires", () => register(PRINCIPAL_ID, "retired"));
  await measure("list the owner's devices", async () => {
    const { subscriptions } = PushListSchema.parse(
      await world.call("listPushSubscriptions", { tenantId: TENANT_ID, principalId: PRINCIPAL_ID }),
    );
    assert.equal(subscriptions.length, 2);
  });

  await measure("pause the subscription and push to both devices", () =>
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
  assert.deepEqual(
    subscriptions.map(({ status }) => status.delivery).sort(),
    ["Delivering", "Failed"],
  );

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
  await measure("mark the deleted webhook endpoint failing", () => setStatus(endpoint.webhookEndpointId, failing));

  assert.deepEqual(written, {
    "create a webhook endpoint for two events": 0,
    "read the webhook endpoint and the list": 0,
    "mark the webhook endpoint failing": 0,
    "mark the webhook endpoint failing again": 0,
    "mark the webhook endpoint delivering": 0,
    "register the owner's device": 0,
    "register the owner's device again unchanged": 0,
    "register a device the push service retires": 0,
    "list the owner's devices": 0,
    "pause the subscription and push to both devices": 0,
    "move the owner's device to another principal": 0,
    "delete the retired device": 0,
    "delete the webhook endpoint": 0,
    "mark the deleted webhook endpoint failing": 0,
  });
});
