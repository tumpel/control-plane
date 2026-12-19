import assert from "node:assert/strict";
import { test } from "node:test";
import { CreateTriggerResultSchema, PushSubscriptionSchema, SubscriptionSchema } from "@tumpel/schemas";
import { z } from "zod";
import { PushService } from "./harness/push.ts";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";

test("pause and end events reach every owner device without manual event selection", async (t) => {
  const pushes = await PushService.listen();
  const world = await World.open();
  t.after(async () => {
    await world.close();
    await pushes.close();
  });
  const host = await world.hostOnline("host-1");
  host.quiet();
  const session = await world.startSession({ prompt: "watch the release", tags: ["role:foreman"] });
  const expiresAt = Date.now() + 60_000;
  const createSubscription = async () =>
    z.object({ created: z.object({ kind: z.literal("Created"), subscription: SubscriptionSchema }) }).parse(
      await world.call("createSubscription", {
        tenantId: TENANT_ID,
        now: Date.now(),
        subscription: {
          sessionId: session.sessionId,
          expiresAt: new Date(expiresAt).toISOString(),
          prompt: "handle release events",
          goal: "the release is finished",
          events: ["TurnCompleted"],
          crewTags: [],
        },
      }),
    ).created.subscription;
  const subscription = await createSubscription();
  await createSubscription();
  const register = async (principalId: string, name: string, events: string[]) => {
    const device = await pushes.device(name);
    await world.call("createPushSubscription", {
      tenantId: TENANT_ID,
      principalId,
      subscription: { ...device, events },
      now: Date.now(),
    });
  };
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

  const path = `/t/${TENANT_ID}/sessions/${session.sessionId}`;
  await world.call("pauseSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    message: "Choose one:\n1. Ship now\n2. Wait for review",
    now: Date.now(),
  });
  assert.deepEqual(
    pushes.received
      .map(({ name, notification }) => ({ name, notification }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    [
      {
        name: "owner-a",
        notification: {
          title: "Subscription paused in app",
          body: "Choose one:\n1. Ship now\n2. Wait for review",
          path,
        },
      },
      {
        name: "owner-b",
        notification: {
          title: "Subscription paused in app",
          body: "Choose one:\n1. Ship now\n2. Wait for review",
          path,
        },
      },
    ],
  );

  pushes.received.length = 0;
  await world.call("completeSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    now: Date.now(),
  });
  assert.deepEqual(pushes.received.map(({ name }) => name).sort(), ["owner-a", "owner-b"]);
  assert.equal(pushes.received.length, 2);
  for (const { notification } of pushes.received) {
    assert.deepEqual(notification, {
      title: "Subscription ended in app",
      body: "The subscription reached its goal.",
      path,
    });
  }

  pushes.received.length = 0;
  await world.tick(expiresAt - Date.now() + 1);
  assert.equal(await world.alarmStep(), true);
  assert.deepEqual(pushes.received.map(({ name }) => name).sort(), ["owner-a", "owner-b"]);
  assert.equal(pushes.received.length, 2);
  for (const { notification } of pushes.received) {
    assert.deepEqual(notification, {
      title: "Subscription ended in app",
      body: "The subscription expired.",
      path,
    });
  }
});

test("one alarm advances schedules and sends a bounded push batch", async (t) => {
  let releaseFirst = (): void => undefined;
  const firstResponse = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let sends = 0;
  const pushes = await PushService.listen(async () => {
    sends++;
    if (sends === 1) await firstResponse;
    return 201;
  });
  const world = await World.open();
  t.after(async () => {
    releaseFirst();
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
  for (let device = 0; device < 26; device++) {
    const registration = await pushes.device(`owner-${device}`);
    await world.call("createPushSubscription", {
      tenantId: TENANT_ID,
      principalId: PRINCIPAL_ID,
      subscription: { ...registration, events: ["TurnCompleted"] },
      now: Date.now(),
    });
  }

  const runAt = Date.now() + 60_000;
  const { created } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      principalId: PRINCIPAL_ID,
      now: Date.now(),
      trigger: {
        name: "due while pushes wait",
        source: { kind: "Schedule", when: { kind: "At", at: new Date(runAt).toISOString() } },
        personaId: session.personaId,
        model: "opus",
        prompt: "run while pushes wait",
        sessionId: session.sessionId,
      },
    }),
  );
  assert.ok(created.kind === "Created");
  const triggerId = created.trigger.triggerId;

  const pausedAt = Date.now();
  const writesBeforePause = world.tenantRowsWritten();
  const pausing = world.call("pauseSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    message: "Choose one:\n1. Ship now\n2. Wait for review",
    now: pausedAt,
  });
  await pushes.firstPush();
  const pauseWrites = world.tenantRowsWritten() - writesBeforePause;
  assert.equal(pauseWrites, 72, `a pause fanned out to 26 devices wrote ${pauseWrites} rows and indexes`);
  assert.equal(pushes.received.length, 1);
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, pausedAt + 10_000);
  assert.equal(await world.alarmStep(), false);
  assert.equal(world.tenantSql().exec("SELECT event_id FROM push_event_deliveries").toArray().length, 26);
  assert.equal(
    world.tenantSql().exec("SELECT payload FROM push_events").toArray().length,
    1,
    "twenty-six devices share one stored payload",
  );
  await world.tick(runAt - Date.now());
  const alarming = world.alarmFire();
  assert.equal(await alarming, true);
  assert.deepEqual(
    world.tenantSql().exec("SELECT trigger_id FROM trigger_schedule_dues WHERE trigger_id = ?", triggerId).toArray(),
    [],
  );
  assert.equal(await world.alarmFire(), false);
  assert.equal(pushes.received.length, 1);
  releaseFirst();
  await pausing;
  await world.settle();
  assert.equal(pushes.received.length, 16);
  assert.equal(await world.alarmStep(), true);
  await world.settle();
  assert.equal(pushes.received.length, 26);
  assert.deepEqual(world.tenantSql().exec("SELECT event_id FROM push_event_deliveries").toArray(), []);
  assert.deepEqual(world.tenantSql().exec("SELECT event_id FROM push_events").toArray(), []);
});

test("a subscription lives through the last millisecond before its expiry", async (t) => {
  const pushes = await PushService.listen();
  const world = await World.open();
  t.after(async () => {
    await world.close();
    await pushes.close();
  });
  const host = await world.hostOnline("host-1");
  host.quiet();
  const session = await world.startSession({ prompt: "watch the release", tags: ["role:foreman"] });
  const expiresAt = Math.floor(Date.now() / 1000) * 1000 + 60_900;
  const subscription = z
    .object({ created: z.object({ kind: z.literal("Created"), subscription: SubscriptionSchema }) })
    .parse(
      await world.call("createSubscription", {
        tenantId: TENANT_ID,
        now: Date.now(),
        subscription: {
          sessionId: session.sessionId,
          expiresAt: new Date(expiresAt).toISOString(),
          prompt: "handle release events",
          goal: "the release is finished",
          events: ["TurnCompleted"],
          crewTags: [],
        },
      }),
    ).created.subscription;
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, expiresAt);
  await world.tick(expiresAt - 1 - Date.now());
  assert.equal(await world.alarmStep(), false);
  assert.deepEqual(
    world
      .tenantSql()
      .exec("SELECT reason FROM subscription_ends WHERE subscription_id = ?", subscription.subscriptionId)
      .toArray(),
    [],
  );
  await world.tick(1);
  assert.equal(await world.alarmStep(), true);
  assert.deepEqual(
    world
      .tenantSql()
      .exec("SELECT reason FROM subscription_ends WHERE subscription_id = ?", subscription.subscriptionId)
      .toArray()
      .map((row) => ({ ...row })),
    [{ reason: "Expired" }],
  );
});
