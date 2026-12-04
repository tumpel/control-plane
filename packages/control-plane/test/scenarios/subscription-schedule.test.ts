import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ListEventsResultSchema,
  ProblemSchema,
  SubscriptionSchema,
  TickSubscriptionResultSchema,
} from "@tumpel/schemas";
import { TENANT_ID, World } from "./harness/world.ts";

test("a scheduled subscription delivers each tick once, and its clock arms nothing while it is paused", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const foreman = await world.startSession({ prompt: "plan the day", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);

  const written = world.tenantRowsWritten();
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/subscriptions",
    JSON.stringify({
      sessionId: foreman.sessionId,
      prompt: "read the open issues and plan the day",
      goal: "the backlog is empty",
      events: [],
      schedule: { cron: "5 12 * * *", timeZone: "Europe/Amsterdam" },
      crewTags: [],
      expiresAt: "2026-11-28T11:00:00Z",
    }),
  );
  assert.equal(created.status, 200);
  const subscription = SubscriptionSchema.parse(await created.json());
  assert.deepEqual(subscription.schedule, { cron: "5 12 * * *", timeZone: "Europe/Amsterdam" });
  assert.equal(world.tenantRowsWritten() - written, 9);
  assert.equal(world.clockAlarm(subscription.subscriptionId), Date.parse("2026-11-21T11:05:00Z"));

  await world.tick(5 * 60_000);
  await host.beats();
  const tickWritten = world.tenantRowsWritten();
  await world.clockStep(subscription.subscriptionId);
  assert.equal(world.tenantRowsWritten() - tickWritten, 26);
  const delivery = host.takeOffer();
  assert.equal(delivery.sessionId, foreman.sessionId);
  assert.match(delivery.prompt, /^read the open issues and plan the day\n/);
  assert.match(delivery.prompt, /"event":"SubscriptionTicked".*"tickAt":"2026-11-21T11:05:00.000Z"/);
  assert.equal(world.clockAlarm(subscription.subscriptionId), Date.parse("2026-11-22T11:05:00Z"));

  const repeated = TickSubscriptionResultSchema.parse(
    await world.call("tickSubscription", {
      tenantId: TENANT_ID,
      subscriptionId: subscription.subscriptionId,
      tickAt: "2026-11-21T11:05:00.000Z",
      now: Date.now(),
    }),
  );
  assert.deepEqual(repeated, { nextTickAt: "2026-11-22T11:05:00.000Z" });
  const { listed } = ListEventsResultSchema.parse(
    await world.call("listEvents", {
      tenantId: TENANT_ID,
      afterEventId: 0,
      events: ["SubscriptionTicked"],
      sessionId: null,
      triggerId: null,
    }),
  );
  assert.equal(listed.kind, "Read");
  assert.equal(listed.page.events.length, 1);

  const path = `/v1/subscriptions/${subscription.subscriptionId}`;
  const paused = await world.fetch(world.owner, "POST", `${path}/pause`, JSON.stringify({ message: "on leave" }));
  assert.equal(paused.status, 200);
  assert.equal(world.clockAlarm(subscription.subscriptionId), null);

  const resumed = await world.fetch(world.owner, "POST", `${path}/resume`);
  assert.equal(resumed.status, 200);
  assert.equal(world.clockAlarm(subscription.subscriptionId), Date.parse("2026-11-22T11:05:00Z"));
});

test("a create is refused when nothing would start a turn or the schedule is invalid or never ticks", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.hostOnline("host-1");
  const foreman = await world.startSession({ prompt: "plan the day", tags: [] });
  const create = {
    sessionId: foreman.sessionId,
    prompt: "plan the day",
    goal: "the backlog is empty",
    events: [],
    crewTags: [],
    expiresAt: "2026-11-28T11:00:00Z",
  };
  const refusals = [
    { schedule: undefined, detail: "the subscription lists no event type and has no schedule" },
    { schedule: { cron: "0 24 * * *", timeZone: "UTC" }, detail: "cron 0 24 * * * has a value out of range" },
    { schedule: { cron: "0 9 * * *", timeZone: "Mars/Base" }, detail: "time zone Mars/Base is not an IANA time zone" },
    { schedule: { cron: "0 9 30 2 *", timeZone: "UTC" }, detail: "cron 0 9 30 2 * in UTC matches no time before" },
  ];
  for (const { schedule, detail } of refusals) {
    const written = world.tenantRowsWritten();
    const refused = await world.fetch(
      world.owner,
      "POST",
      "/v1/subscriptions",
      JSON.stringify({ ...create, schedule }),
    );
    assert.equal(refused.status, 400);
    const problem = ProblemSchema.parse(await refused.json());
    assert.equal(problem.code, "InvalidRequest");
    assert.ok(problem.detail.startsWith(detail), problem.detail);
    assert.equal(world.tenantRowsWritten() - written, 0);
  }
});
