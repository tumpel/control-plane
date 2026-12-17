import assert from "node:assert/strict";
import { test } from "node:test";
import { DeleteSessionResultSchema, PushSubscriptionSchema } from "@tumpel/schemas";
import { z } from "zod";
import { EVENT_RETENTION_MS } from "../../src/tenant-events.ts";
import { PushService } from "./harness/push.ts";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";

test("session deletion and event pruning leave queued decisions deliverable", async (t) => {
  let status = 500;
  const pushes = await PushService.listen(() => status);
  const world = await World.open();
  t.after(async () => {
    await world.close();
    await pushes.close();
  });
  const host = await world.hostOnline("host-1");
  host.quiet();
  const session = await world.startSession({ prompt: "watch the release", tags: ["role:foreman"] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.finishes(offer);
  const subscription = await world.subscribe(session, {
    prompt: "handle release events",
    goal: "the release is finished",
    events: ["TurnCompleted"],
    crewTags: [],
  });
  const device = await pushes.device("owner");
  await world.call("createPushSubscription", {
    tenantId: TENANT_ID,
    principalId: PRINCIPAL_ID,
    subscription: { ...device, events: ["TurnCompleted"] },
    now: Date.now(),
  });
  t.mock.method(console, "error", () => undefined);
  await world.call("pauseSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    message: "Choose one:\n1. Ship now\n2. Wait for review",
    now: Date.now(),
  });
  assert.equal(pushes.received.length, 1);
  const pauseEventId = Number(world.tenantSql().exec("SELECT event_id FROM push_deliveries").one().event_id);
  await world.call("completeSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    now: Date.now(),
  });
  assert.equal(pushes.received.length, 2);
  await world.call("stopSession", {
    tenantId: TENANT_ID,
    sessionId: session.sessionId,
    cancelledBy: null,
    now: Date.now(),
  });
  const teardown = z.object({ boxId: z.string() }).parse(host.take("BoxTeardown"));
  await host.says({ type: "BoxGone", sessionId: session.sessionId, boxId: teardown.boxId });
  const deleted = DeleteSessionResultSchema.parse(
    await world.call("deleteSession", { tenantId: TENANT_ID, sessionId: session.sessionId }),
  ).deleted;
  assert.equal(deleted.kind, "Deleted");
  const queued = world
    .tenantSql()
    .exec<{ event_id: number }>("SELECT event_id FROM push_deliveries ORDER BY event_id")
    .toArray()
    .map(({ event_id }) => event_id);
  assert.equal(queued.length, 2);
  assert.equal(queued[0], pauseEventId);
  assert.equal(
    world.tenantSql().exec("SELECT session_id FROM sessions WHERE session_id = ?", session.sessionId).toArray().length,
    0,
  );

  await world.tick(EVENT_RETENTION_MS + 1_000);
  const laterHost = await world.hostOnline("host-2");
  laterHost.quiet();
  await world.startSession({ prompt: "a later session prunes the old log", tags: [] });
  const laterOffer = laterHost.takeOffer();
  await laterHost.claims(laterOffer);
  await laterHost.finishes(laterOffer);
  assert.equal(
    world
      .tenantSql()
      .exec("SELECT event_id FROM events")
      .toArray()
      .some(({ event_id }) => queued.includes(Number(event_id))),
    false,
  );
  assert.deepEqual(
    world
      .tenantSql()
      .exec("SELECT event_id FROM push_deliveries ORDER BY event_id")
      .toArray()
      .map(({ event_id }) => Number(event_id)),
    queued,
  );

  status = 201;
  assert.equal(await world.alarmStep(), true);
  assert.equal(pushes.received.length, 4);
  assert.deepEqual(
    pushes.received.slice(-2).map(({ notification }) => notification.body),
    ["Choose one:\n1. Ship now\n2. Wait for review", "The subscription reached its goal."],
  );
  assert.deepEqual(world.tenantSql().exec("SELECT event_id FROM push_deliveries").toArray(), []);
});

test("a gone endpoint records later decisions without sending until it is registered again", async (t) => {
  let status = 410;
  const pushes = await PushService.listen(() => status);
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
  const device = await pushes.device("gone");
  await world.call("createPushSubscription", {
    tenantId: TENANT_ID,
    principalId: PRINCIPAL_ID,
    subscription: { ...device, events: ["TurnCompleted"] },
    now: Date.now(),
  });
  t.mock.method(console, "error", () => undefined);
  const failedAt = Date.now();
  await world.call("pauseSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    message: "Choose one:\n1. Ship now\n2. Wait for review",
    now: failedAt,
  });
  assert.equal(pushes.received.length, 1);
  assert.deepEqual(world.tenantSql().exec("SELECT event_id FROM push_deliveries").toArray(), []);
  const response = await world.fetch(world.owner, "GET", "/v1/push-subscriptions");
  assert.equal(response.status, 200);
  const [failed] = z.array(PushSubscriptionSchema).parse(await response.json());
  assert.ok(failed);
  assert.equal(failed.endpoint, device.endpoint);
  const failure = world
    .tenantSql()
    .exec<{ event_id: number; detail: string; failed_at: number }>(
      "SELECT event_id, detail, failed_at FROM push_delivery_failures",
    )
    .one();
  assert.deepEqual(failed.status, {
    delivery: "Failed",
    eventId: failure.event_id,
    detail: "the push service answered HTTP 410; this registration can no longer receive pushes",
    failedAt: new Date(failedAt).toISOString(),
  });
  assert.deepEqual(
    { ...failure },
    {
      event_id: failure.event_id,
      detail: "the push service answered HTTP 410; this registration can no longer receive pushes",
      failed_at: failedAt,
    },
  );
  assert.equal(
    world.tenantSql().exec<{ disabled_at: number }>("SELECT disabled_at FROM push_subscriptions").one().disabled_at,
    failedAt,
  );

  await world.call("resumeSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    now: Date.now(),
  });
  await world.call("completeSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    now: Date.now(),
  });
  assert.equal(pushes.received.length, 1);
  assert.deepEqual(world.tenantSql().exec("SELECT event_id FROM push_deliveries").toArray(), []);
  const missed = world
    .tenantSql()
    .exec<{ event_id: number; detail: string; failed_at: number }>(
      "SELECT event_id, detail, failed_at FROM push_delivery_failures ORDER BY event_id",
    )
    .toArray()
    .map((row) => ({ ...row }));
  assert.equal(missed.length, 2);
  assert.deepEqual(missed[0], { ...failure });
  assert.ok(missed[1]);
  assert.ok(missed[1].event_id > failure.event_id);
  assert.equal(
    missed[1].detail,
    "the push service retired this registration after HTTP 404 or 410; this notification was not sent",
  );

  status = 201;
  await world.call("createPushSubscription", {
    tenantId: TENANT_ID,
    principalId: PRINCIPAL_ID,
    subscription: { ...device, events: ["TurnCompleted"] },
    now: Date.now(),
  });
  assert.equal(world.tenantSql().exec("SELECT disabled_at FROM push_subscriptions").one().disabled_at, null);
  const later = await world.subscribe(session, {
    prompt: "handle a later decision",
    goal: "the later decision is finished",
    events: ["TurnCompleted"],
    crewTags: [],
  });
  await world.call("completeSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: later.subscriptionId,
    now: Date.now(),
  });
  assert.equal(pushes.received.length, 2);
  assert.deepEqual(
    world
      .tenantSql()
      .exec("SELECT event_id, detail, failed_at FROM push_delivery_failures ORDER BY event_id")
      .toArray()
      .map((row) => ({ ...row })),
    missed,
  );
});
