import assert from "node:assert/strict";
import { after, test } from "node:test";
import { claimTurn } from "../../control-plane-test/test/turns.ts";
import { boxGone, type Created, HOUR, harness, openTenant, planFor } from "./hosted-tenant.ts";

after(() => harness.close());

test("a queued session takes a subscription, and its first delivery holds the crew event that came before it ran", async (t) => {
  const opened = await openTenant("planned", ["planned"]);
  const { tenant, call, store, runTurn, stopSession, queueSessions, connect } = opened;
  await tenant().wakeForReal();
  await runTurn("full", "planned", 16_000);
  await runTurn("crew", "planned", 64);
  const channel = await connect("planned", ["full", "crew"]);
  t.after(channel.close);
  await queueSessions(1);
  const [queued] = (await store("SELECT session_id AS sessionId FROM queued_starts")) as { sessionId: string }[];
  assert.ok(queued);

  const created = await planFor(call, queued.sessionId);
  assert.equal(created.kind, "Created");
  const subscriptionId = created.subscription?.subscriptionId;
  const failedAt = new Date().toISOString();
  await channel.send({ type: "TurnFailed", turnId: "crew", reason: "HarnessExited", detail: "crew broke", failedAt });
  await call("pauseSubscription", {
    subscriptionId,
    message: "wait",
    now: Date.now(),
    caller: { kind: "Person", principalId: "principal" },
  });
  await call("resumeSubscription", { subscriptionId, now: Date.now() });
  const { subscriptions } = (await call("listSubscriptions", { filter: { sessionId: queued.sessionId } })) as {
    subscriptions: { subscriptionId: string; state: string }[];
  };
  assert.deepEqual(
    subscriptions.map(({ subscriptionId, state }) => ({ subscriptionId, state })),
    [{ subscriptionId, state: "Active" }],
  );

  await stopSession("full");
  await channel.send(boxGone("full"));
  const { turnId } = await claimTurn(channel);
  await channel.send({ type: "TurnFailed", turnId, reason: "HarnessExited", detail: "first turn ended", failedAt });
  const delivery = await claimTurn(channel);
  assert.equal(delivery.sessionId, queued.sessionId);
  assert.match(delivery.prompt, /The plan[\s\S]*crew broke/);
});

test("a crew session that passes the soft limit on wake-up triggers shows in its foreman's next turn, with who holds most", async (t) => {
  const { tenant, call, store, runTurn, stopSession, queueSessions, connect } = await openTenant("waits", ["waits"]);
  await tenant().wakeForReal();
  await runTurn("full", "waits", 16_000);
  await runTurn("crew", "waits", 64);
  await store(
    "UPDATE session_records SET details = json_set(details, '$.tags', json_array('crew:x')) WHERE session_id = 'crew'",
  );
  await store("UPDATE personas SET tumpel_mcp = 1");
  const channel = await connect("waits", ["full", "crew"]);
  t.after(channel.close);
  await queueSessions(1);
  const [queued] = (await store("SELECT session_id AS sessionId FROM queued_starts")) as { sessionId: string }[];
  assert.ok(queued);
  const created = await planFor(call, queued.sessionId, { events: ["WakeTriggersNearLimit"], crewTags: ["crew:x"] });
  assert.equal(created.kind, "Created");

  const source = { kind: "GitHub", event: "status", conditions: [] };
  const by = { principalId: "principal", caller: { kind: "Person", principalId: "principal" }, now: Date.now() };
  for (const wakeName of ["pr-1", "pr-2"]) {
    const triggers = Array.from({ length: 9 }, (_, at) => ({ triggerId: `${wakeName}-${at}`, source, prompt: "Look" }));
    await call("setWakeTriggers", { sessionId: "crew", wakeName, triggers, ...by });
  }
  const trigger = { name: "review", source, personaId: "persona", sessionId: "crew", prompt: "Look" };
  const { created: added } = (await call("createTrigger", { trigger, ...by })) as { created: Created };
  assert.equal(added.kind, "Created");

  const filter = { events: ["WakeTriggersNearLimit"], sessionId: "crew", triggerId: null, afterEventId: 0 };
  const { listed } = (await call("listEvents", filter)) as { listed: { page: { events: object[] } } };
  const [signal, ...others] = listed.page.events;
  assert.deepEqual(others, []);
  assert.partialDeepStrictEqual(signal, {
    scope: "Session",
    used: 19,
    soft: 18,
    hard: 30,
    holders: [{ sessionId: "crew", used: 19 }],
  });

  await stopSession("full");
  await channel.send(boxGone("full"));
  const { turnId } = await claimTurn(channel);
  const failedAt = new Date().toISOString();
  await channel.send({ type: "TurnFailed", turnId, reason: "HarnessExited", detail: "first turn ended", failedAt });
  const delivery = await claimTurn(channel);
  assert.equal(delivery.sessionId, queued.sessionId);
  assert.ok(delivery.prompt.includes(JSON.stringify(signal)), delivery.prompt);
});

for (const ending of ["stopSession", "archiveSession", "cancelTurn", "deleteSession"]) {
  test(`${ending} on a queued start ends its subscription and leaves none of it behind`, async (t) => {
    const hostId = `ends-${ending}`;
    const { call, store, runTurn, queueSessions, connect } = await openTenant(hostId, [hostId]);
    await runTurn("full", hostId, 16_000);
    const channel = await connect(hostId, ["full"]);
    t.after(channel.close);
    await queueSessions(1);
    const [queued] = await store("SELECT session_id AS sessionId, turn_id AS turnId FROM queued_starts");
    const { sessionId, turnId } = queued as { sessionId: string; turnId: string };
    const { subscription } = await planFor(call, sessionId);
    assert.ok(subscription);
    const { subscriptionId } = subscription;

    const cancelledBy = "a person";
    await call(ending, { ...(ending === "cancelTurn" ? { turnId } : { sessionId }), cancelledBy, now: Date.now() });

    const filter = { events: ["SubscriptionEnded"], sessionId, triggerId: null, afterEventId: 0 };
    const { listed } = (await call("listEvents", filter)) as { listed: { page: { events: { reason: string }[] } } };
    assert.deepEqual(
      listed.page.events.map(({ reason }) => reason),
      ["SessionArchived"],
    );
    assert.deepEqual(await call("getSubscription", { subscriptionId }), { subscription: null });
  });
}

const waitingWithPlan = async (tenantId: string, lifetimeMs: number) => {
  const opened = await openTenant(tenantId, [tenantId]);
  const { tenant, call, store, runTurn, stopSession, queueSessions, connect } = opened;
  for (const [id, memoryMib] of [
    ["full", 16_000],
    ["crew", 64],
    ["other", 64],
  ] as const)
    await runTurn(id, tenantId, memoryMib);
  const channel = await connect(tenantId, ["full", "crew", "other"]);
  await queueSessions(1);
  const [queued] = (await store("SELECT session_id AS sessionId FROM queued_starts")) as { sessionId: string }[];
  assert.ok(queued);
  const { sessionId } = queued;
  const { subscription } = await planFor(call, sessionId, { now: await tenant().pass(0), lifetimeMs });
  assert.ok(subscription);
  const { subscriptionId } = subscription;
  return {
    tenant,
    channel,
    failCrew: () =>
      channel.send({
        type: "TurnFailed",
        turnId: "crew",
        reason: "HarnessExited",
        detail: "crew broke",
        failedAt: new Date().toISOString(),
      }),
    stopOther: async () => {
      await stopSession("other");
      await channel.send(boxGone("other"));
    },
    place: async () => {
      await channel.beat({ sessionIds: ["full"], turnIds: ["full"] });
      await stopSession("full");
      await channel.send(boxGone("full"));
      await claimTurn(channel);
    },
    read: async () =>
      ((await call("getSubscription", { subscriptionId })) as { subscription: Record<string, unknown> }).subscription,
    turns: async () => ((await call("listTurns", { sessionId, limit: 10 })) as { turns: unknown[] }).turns.length,
  };
};

for (const lost of ["a crew event", "only unrelated events"]) {
  test(`a session placed after the event log lost ${lost} pauses its subscription and gets no turn for it`, async (t) => {
    const id = lost === "a crew event" ? "lost-crew" : "lost-other";
    const { tenant, channel, failCrew, stopOther, place, read, turns } = await waitingWithPlan(id, 30 * 24 * HOUR);
    t.after(channel.close);
    await (lost === "a crew event" ? failCrew() : stopOther());
    await tenant().pass(8 * 24 * HOUR);
    await place();
    const { state, reason } = await read();
    assert.equal(state, "Paused");
    assert.match((reason as { message: string }).message, /crew events may have left the event log unread/);
    assert.equal(await turns(), 1);
  });
}

test("the alarm ends the subscription of a session that is still queued when it expires", async (t) => {
  const { tenant, channel, read } = await waitingWithPlan("expires", HOUR);
  t.after(channel.close);
  await tenant().pass(HOUR);
  await tenant().ringDue();
  const { state, reason } = await read();
  assert.deepEqual({ state, reason }, { state: "Ended", reason: "Expired" });
});

test("a session placed after its subscription expired but before the alarm gets no turn for it", async (t) => {
  const { tenant, channel, failCrew, place, read, turns } = await waitingWithPlan("expired", HOUR);
  t.after(channel.close);
  await failCrew();
  await tenant().pass(HOUR);
  await place();
  assert.equal(await turns(), 1);
  const { state, reason } = await read();
  assert.deepEqual({ state, reason }, { state: "Ended", reason: "Expired" });
});
