import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { PushSubscriptionSchema } from "@tumpel/schemas";
import { z } from "zod";
import { PushService } from "./harness/push.ts";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";

test("an account change during an earlier send excludes the previous owner's next device", async (t) => {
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
  const devices = new Map<string, { endpoint: string; keys: { p256dh: string; auth: string } }>();
  for (const name of ["owner-a", "owner-b"]) {
    const device = await pushes.device(name);
    devices.set(name, device);
    await world.call("createPushSubscription", {
      tenantId: TENANT_ID,
      principalId: PRINCIPAL_ID,
      subscription: { ...device, events: ["TurnCompleted"] },
      now: Date.now(),
    });
  }

  const pausing = world.call("pauseSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    message: "Choose one:\n1. Ship now\n2. Wait for review",
    now: Date.now(),
  });
  await pushes.firstPush();
  assert.equal(pushes.received.length, 1);
  const firstName = pushes.received[0]?.name;
  assert.ok(firstName);
  const switchedName = firstName === "owner-a" ? "owner-b" : "owner-a";
  const switched = devices.get(switchedName);
  assert.ok(switched);
  const switching = world.call("createPushSubscription", {
    tenantId: TENANT_ID,
    principalId: "principal-other",
    subscription: { ...switched, events: ["TurnCompleted"] },
    now: Date.now(),
  });
  for (let turns = 0; turns < 1_000; turns++) {
    const owner = world
      .tenantSql()
      .exec("SELECT principal_id FROM push_subscriptions WHERE endpoint = ?", switched.endpoint)
      .one().principal_id;
    if (owner === "principal-other") break;
    await nextTurn();
  }
  assert.deepEqual(
    world
      .tenantSql()
      .exec(
        "SELECT event_id FROM push_event_deliveries WHERE push_subscription_id = (SELECT push_subscription_id FROM push_subscriptions WHERE endpoint = ?)",
        switched.endpoint,
      )
      .toArray(),
    [],
  );
  releaseFirst();
  await Promise.all([pausing, switching]);
  assert.deepEqual(
    pushes.received.map(({ name }) => name),
    [firstName],
  );
  const list = async (principalId: string) =>
    z
      .object({ subscriptions: PushSubscriptionSchema.array() })
      .parse(await world.call("listPushSubscriptions", { tenantId: TENANT_ID, principalId }));
  assert.equal((await list(PRINCIPAL_ID)).subscriptions.length, 1);
  assert.equal((await list("principal-other")).subscriptions[0]?.endpoint, switched.endpoint);
});

test("an account change removes the old owner's retry and its stale alarm", async (t) => {
  const posts: number[] = [];
  const pushes = await PushService.listen(() => {
    posts.push(Date.now());
    return 500;
  });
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
  const device = await pushes.device("shared-browser");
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
  assert.equal(posts.length, 1);
  const retryAt = Number(world.tenantSql().exec("SELECT due_at FROM push_event_deliveries").one().due_at);

  await world.call("createPushSubscription", {
    tenantId: TENANT_ID,
    principalId: "principal-other",
    subscription: { ...device, events: ["TurnCompleted"] },
    now: Date.now(),
  });
  assert.deepEqual(world.tenantSql().exec("SELECT event_id FROM push_event_deliveries").toArray(), []);
  assert.deepEqual(world.tenantSql().exec("SELECT event_id FROM push_delivery_failures").toArray(), []);
  assert.deepEqual(world.tenantSql().exec("SELECT event_id FROM push_events").toArray(), []);
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, Date.parse(subscription.expiresAt));
  await world.tick(retryAt - Date.now());
  assert.equal(await world.alarmStep(), false);
  assert.equal(posts.length, 1);
});

test("a response for rotated browser keys cannot discard the queued decision", async (t) => {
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
  const device = await pushes.device("owner");
  await world.call("createPushSubscription", {
    tenantId: TENANT_ID,
    principalId: PRINCIPAL_ID,
    subscription: { ...device, events: ["TurnCompleted"] },
    now: Date.now(),
  });

  const pausing = world.call("pauseSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    message: "Choose one:\n1. Ship now\n2. Wait for review",
    now: Date.now(),
  });
  await pushes.firstPush();
  assert.equal(pushes.received.length, 1);
  const rotated = await pushes.device("owner");
  assert.equal(rotated.endpoint, device.endpoint);
  assert.notEqual(rotated.keys.p256dh, device.keys.p256dh);
  const rotating = world.call("createPushSubscription", {
    tenantId: TENANT_ID,
    principalId: PRINCIPAL_ID,
    subscription: { ...rotated, events: ["TurnCompleted"] },
    now: Date.now(),
  });
  for (let turns = 0; turns < 10_000; turns++) {
    const current = world
      .tenantSql()
      .exec("SELECT p256dh FROM push_subscriptions WHERE endpoint = ?", device.endpoint)
      .one().p256dh;
    if (current === rotated.keys.p256dh) break;
    await nextTurn();
  }
  releaseFirst();
  await Promise.all([pausing, rotating]);
  assert.equal(world.tenantSql().exec("SELECT event_id FROM push_event_deliveries").toArray().length, 1);
  assert.deepEqual(world.tenantSql().exec("SELECT event_id FROM push_delivery_failures").toArray(), []);

  assert.equal(await world.alarmStep(), true);
  assert.equal(pushes.received.length, 2);
  assert.deepEqual(
    pushes.received.map(({ name }) => name),
    ["owner", "owner"],
  );
  assert.deepEqual(world.tenantSql().exec("SELECT event_id FROM push_event_deliveries").toArray(), []);
});

test("a same-key refresh during a held send keeps the in-flight delivery", async (t) => {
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
  const device = await pushes.device("owner");
  await world.call("createPushSubscription", {
    tenantId: TENANT_ID,
    principalId: PRINCIPAL_ID,
    subscription: { ...device, events: ["TurnCompleted"] },
    now: Date.now(),
  });

  const pausing = world.call("pauseSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    message: "Choose one:\n1. Ship now\n2. Wait for review",
    now: Date.now(),
  });
  await pushes.firstPush();
  assert.equal(pushes.received.length, 1);
  const sealedBefore = world
    .tenantSql()
    .exec("SELECT auth_sealed FROM push_subscriptions WHERE endpoint = ?", device.endpoint)
    .one().auth_sealed;
  await world.call("createPushSubscription", {
    tenantId: TENANT_ID,
    principalId: PRINCIPAL_ID,
    subscription: { ...device, events: ["TurnCompleted"] },
    now: Date.now(),
  });
  assert.equal(
    world.tenantSql().exec("SELECT auth_sealed FROM push_subscriptions WHERE endpoint = ?", device.endpoint).one()
      .auth_sealed,
    sealedBefore,
  );
  releaseFirst();
  await pausing;
  assert.equal(pushes.received.length, 1);
  assert.deepEqual(world.tenantSql().exec("SELECT event_id FROM push_event_deliveries").toArray(), []);
  assert.deepEqual(world.tenantSql().exec("SELECT event_id FROM push_delivery_failures").toArray(), []);
});

test("deleting a device with a queued retry drops the payload no other device waits for", async (t) => {
  const pushes = await PushService.listen(() => 500);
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
  const ids: string[] = [];
  for (const name of ["kept", "deleted"]) {
    const device = await pushes.device(name);
    const { subscription: created } = z.object({ subscription: PushSubscriptionSchema }).parse(
      await world.call("createPushSubscription", {
        tenantId: TENANT_ID,
        principalId: PRINCIPAL_ID,
        subscription: { ...device, events: ["TurnCompleted"] },
        now: Date.now(),
      }),
    );
    ids.push(created.pushSubscriptionId);
  }
  await world.call("pauseSubscription", {
    tenantId: TENANT_ID,
    subscriptionId: subscription.subscriptionId,
    message: "Choose one:\n1. Ship now\n2. Wait for review",
    now: Date.now(),
  });
  const events = () => world.tenantSql().exec("SELECT event_id FROM push_events").toArray().length;
  assert.equal(world.tenantSql().exec("SELECT event_id FROM push_event_deliveries").toArray().length, 2);
  assert.equal(events(), 1);

  for (const [index, pushSubscriptionId] of ids.entries()) {
    await world.call("deletePushSubscription", { tenantId: TENANT_ID, principalId: PRINCIPAL_ID, pushSubscriptionId });
    assert.equal(events(), index === 0 ? 1 : 0, `after deleting device ${index + 1} of 2`);
  }
});

test("a device with more queued events than one statement can bind is removed and transferred", async (t) => {
  const pushes = await PushService.listen(() => 201);
  const world = await World.open();
  t.after(async () => {
    await world.close();
    await pushes.close();
  });
  const ids: Record<string, string> = {};
  const devices: Record<string, Awaited<ReturnType<typeof pushes.device>>> = {};
  for (const name of ["transferred", "deleted"]) {
    devices[name] = await pushes.device(name);
    const { subscription: created } = z.object({ subscription: PushSubscriptionSchema }).parse(
      await world.call("createPushSubscription", {
        tenantId: TENANT_ID,
        principalId: PRINCIPAL_ID,
        subscription: { ...devices[name], events: ["TurnCompleted"] },
        now: Date.now(),
      }),
    );
    ids[name] = created.pushSubscriptionId;
  }
  const sql = world.tenantSql();
  const later = Date.now() + 3_600_000;
  for (let eventId = 1_000_000; eventId < 1_000_101; eventId++) {
    sql.exec(
      "INSERT INTO push_events (event_id, principal_id, repository, payload, event_created_at) VALUES (?, ?, ?, ?, ?)",
      eventId,
      PRINCIPAL_ID,
      "owner/repo",
      "{}",
      Date.now(),
    );
    for (const pushSubscriptionId of Object.values(ids)) {
      sql.exec(
        "INSERT INTO push_event_deliveries (event_id, push_subscription_id, attempts, due_at) VALUES (?, ?, 0, ?)",
        eventId,
        pushSubscriptionId,
        later,
      );
    }
  }
  const count = (table: string) => sql.exec(`SELECT event_id FROM ${table}`).toArray().length;

  await world.call("createPushSubscription", {
    tenantId: TENANT_ID,
    principalId: "principal-other",
    subscription: { ...devices.transferred, events: ["TurnCompleted"] },
    now: Date.now(),
  });
  assert.equal(count("push_event_deliveries"), 101);
  assert.equal(count("push_events"), 101, "the deleted device still waits for every event");

  assert.deepEqual(
    await world.call("deletePushSubscription", {
      tenantId: TENANT_ID,
      principalId: PRINCIPAL_ID,
      pushSubscriptionId: ids.deleted,
    }),
    { deleted: true },
  );
  assert.equal(count("push_event_deliveries"), 0);
  assert.equal(count("push_events"), 0);
});
