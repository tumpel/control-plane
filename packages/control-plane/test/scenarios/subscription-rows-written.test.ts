import assert from "node:assert/strict";
import { test } from "node:test";
import { CreateSubscriptionResultSchema, SubscriptionSchema, SubscriptionSummarySchema } from "@tumpel/schemas";
import { listItems } from "../listed.ts";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";

test("a crew subscription that matches, delivers, pauses, resumes, ends and expires writes main's tenant rows", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const foreman = await world.startSession({ prompt: "plan the epic", tags: ["role:foreman"] });
  const enabled = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${foreman.personaId}`,
    JSON.stringify({ tumpelMcp: true }),
  );
  assert.equal(enabled.status, 200);
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  await host.finishes(foremanTurn);
  const watcher = await world.startSession({ prompt: "watch the release", tags: [] });
  const watcherTurn = host.takeOffer();
  await host.claims(watcherTurn);
  await host.finishes(watcherTurn);
  await world.settle();

  const written: Record<string, number> = {};
  const measure = async <T>(step: string, run: () => Promise<T>): Promise<T> => {
    const before = world.tenantRowsWritten();
    const result = await run();
    await world.settle();
    written[step] = world.tenantRowsWritten() - before;
    return result;
  };
  const answered = async (method: string, path: string, body?: object): Promise<Response> => {
    const response = await world.fetch(
      world.owner,
      method,
      path,
      body === undefined ? undefined : JSON.stringify(body),
    );
    assert.ok(response.status < 300, await response.clone().text());
    return response;
  };

  const subscription = await measure("create a crew subscription", () =>
    world.subscribe(foreman, {
      prompt: "hand out the next step of the epic",
      goal: "the epic is merged",
      events: ["StartRefused", "TurnCompleted", "TurnFailed"],
      crewTags: ["crew:epic"],
    }),
  );
  const path = `/v1/subscriptions/${subscription.subscriptionId}`;

  const crew = await world.startSession({ prompt: "build part one", tags: ["crew:epic"] });
  const crewTurn = host.takeOffer();
  assert.equal(crewTurn.sessionId, crew.sessionId);
  await host.claims(crewTurn);
  await measure("a crew turn completes and queues a delivery", () => host.finishes(crewTurn));
  const delivery = host.takeOffer();
  assert.equal(delivery.sessionId, foreman.sessionId);
  await host.claims(delivery);
  await measure("the delivery completes", () => host.finishes(delivery));

  await measure("a start refusal counts and queues a delivery", async () =>
    assert.deepEqual(
      await world.call("recordStartRefusal", {
        tenantId: TENANT_ID,
        refusal: { code: "ModelUnsupported", detail: "The model is unavailable." },
        caller: { kind: "Person", principalId: PRINCIPAL_ID },
        personaId: foreman.personaId,
        model: "opus",
        requestedTags: ["crew:epic"],
        now: Date.now(),
      }),
      { kind: "Recorded" },
    ),
  );
  const refusalDelivery = host.takeOffer();
  assert.equal(refusalDelivery.sessionId, foreman.sessionId);
  await host.claims(refusalDelivery);
  await measure("the refusal delivery completes", () => host.finishes(refusalDelivery));

  const expiresAt = Date.now() + 60_000;
  const expiring = await measure("create a subscription that expires in a minute", async () => {
    const { created } = CreateSubscriptionResultSchema.parse(
      await world.call("createSubscription", {
        tenantId: TENANT_ID,
        now: Date.now(),
        subscription: {
          sessionId: watcher.sessionId,
          expiresAt: new Date(expiresAt).toISOString(),
          prompt: "handle release events",
          goal: "the release is finished",
          events: ["TurnCompleted"],
          crewTags: [],
        },
      }),
    );
    if (created.kind !== "Created") assert.fail(created.kind);
    return created.subscription;
  });

  await measure("read the subscription and the list", async () => {
    assert.equal(SubscriptionSchema.parse(await (await answered("GET", path)).json()).state, "Active");
    const listed = listItems(SubscriptionSummarySchema).parse(
      await (await answered("GET", "/v1/subscriptions")).json(),
    );
    assert.deepEqual(
      listed.map(({ subscriptionId }) => subscriptionId).sort(),
      [subscription.subscriptionId, expiring.subscriptionId].sort(),
    );
  });

  await measure("pause the subscription by request", () => answered("POST", `${path}/pause`, { message: "hold on" }));
  await measure("resume the subscription", () => answered("POST", `${path}/resume`));
  await measure("complete the subscription", () => answered("POST", `${path}/complete`));
  assert.equal((await world.subscription(subscription.subscriptionId)).state, "Ended");

  host.quiet();
  await measure("expire the other subscription", async () => {
    await world.tick(expiresAt - Date.now() + 1);
    assert.equal(await world.alarmStep(), true);
  });
  assert.equal((await world.subscription(expiring.subscriptionId)).state, "Ended");

  await measure("delete the ended subscription", () => answered("DELETE", path));

  assert.deepEqual(written, {
    "create a crew subscription": 13,
    "create a subscription that expires in a minute": 7,
    "a crew turn completes and queues a delivery": 55,
    "the delivery completes": 33,
    "a start refusal counts and queues a delivery": 29,
    "the refusal delivery completes": 33,
    "read the subscription and the list": 0,
    "pause the subscription by request": 9,
    "resume the subscription": 5,
    "complete the subscription": 9,
    "expire the other subscription": 9,
    "delete the ended subscription": 8,
  });
});
