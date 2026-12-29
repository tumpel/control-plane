import assert from "node:assert/strict";
import { after, test } from "node:test";
import { claimTurn, goTurn } from "../../control-plane-test/test/turns.ts";
import { mergeOwnLimits } from "../src/limits.ts";
import { env, harness, planFor, supervisorApi, turnRequests } from "./hosted-tenant.ts";
import { failure, openLine, PERSON } from "./open-line.ts";

type Fired = { fired: { kind: string } };

after(() => harness.close());

test("a waiting turn keeps its place while its host is gone, and the same question gets the same answer", async (t) => {
  const { startNow, turnOf, sessionOf, waitingTurns, disconnect, reconnect } = await openLine(t, "away");
  const { sessionId } = await startNow();
  await disconnect();
  assert.deepEqual(await waitingTurns(), [0]);
  const back = await reconnect();
  const received = back.received();
  const offer = await goTurn(back, sessionId);
  assert.equal((await turnOf(offer.turnId)).state, "Running");
  await disconnect();
  const again = await reconnect([], received);
  assert.equal((await again.next("TurnGo")).offer.turnId, offer.turnId);
  assert.equal((await turnOf(offer.turnId)).state, "Running");
  assert.equal((await sessionOf(sessionId)).state, "Running");
  await again.send({ type: "TurnReady", sessionId, waiting: [{ turnId: offer.turnId, prompt: offer.prompt }] });
  assert.equal((await again.next("TurnGo")).offer.turnId, offer.turnId);
});

test("a waiting turn is stopped while its host is gone, and the host's question brings its prompt", async (t) => {
  const { channel, startNow, send, cancel, turnOf, disconnect, reconnect } = await openLine(t, "stopped");
  const { sessionId } = await startNow();
  await goTurn(channel(), sessionId);
  const { turn } = await send(sessionId, "later");
  await disconnect();
  assert.match((await turnOf(turn.turnId)).prompt, /^This prompt waits on host stopped, which doesn't answer now$/);
  assert.equal((await cancel(turn.turnId)).cancelled.kind, "Cancelled");
  assert.equal((await turnOf(turn.turnId)).reason, "Cancelled");

  const back = await reconnect([sessionId]);
  await back.ready(sessionId);
  assert.deepEqual((await back.next("TurnNotWanted")).turnIds, [turn.turnId]);
  assert.equal((await turnOf(turn.turnId)).prompt, "later");
});

for (const [address, from] of [
  ["old", {}],
  ["new", { origin: supervisorApi }],
] as const) {
  test(`a host that comes back on version 63 at the ${address} address before it confirmed its answers comes online`, async (t) => {
    const { channel, startNow, turnOf, disconnect, reconnect } = await openLine(t, `back-${address}`);
    const { sessionId } = await startNow();
    const received = channel().received();
    const unknown = "0190a0a0-0000-7000-8000-000000000003";
    await Promise.all([
      channel().ready(sessionId),
      channel().send({ type: "TurnReady", sessionId: unknown, waiting: [{ turnId: unknown, prompt: "gone" }] }),
    ]);
    const { turnId } = (await channel().next("TurnGo")).offer;
    await disconnect();

    const back = await reconnect([], received, { ...from, protocolVersion: 63 });
    const withdrawn = [await back.next("TurnWithdrawn"), await back.next("TurnWithdrawn")];
    assert.deepEqual(
      withdrawn.map((each) => each.turnId),
      [turnId, unknown],
    );
    await back.beat({ sessionIds: [], turnIds: [] });
    assert.equal((await turnOf(turnId)).state, "Failed");
  });
}

test("a waiting turn that its host lost ends when the host connects, and the others keep their place", async (t) => {
  const { channel, line, startNow, send, turnOf, disconnect, reconnect } = await openLine(t, "lossy");
  const { sessionId } = await startNow();
  await goTurn(channel(), sessionId);
  const { turn: kept } = await send(sessionId, "kept");
  const { turn: lost } = await send(sessionId, "lost");
  await disconnect();
  line.turns.delete(lost.turnId);
  const back = await reconnect([sessionId]);
  const ended = await turnOf(lost.turnId);
  assert.deepEqual([ended.state, ended.reason], ["Failed", "HostDropped"]);
  assert.match(ended.detail ?? "", /came back without this turn/);
  assert.equal((await turnOf(kept.turnId)).prompt, "kept");
  await back.send(failure(lost.turnId, "StorageFailed"));
  assert.equal((await turnOf(lost.turnId)).reason, "HostDropped");
});

test("the waiting turns of a host that comes back below version 64 end at once", async (t) => {
  const { channel, startNow, send, turnOf, turnsOf, disconnect, reconnect } = await openLine(t, "downgraded");
  const { sessionId } = await startNow();
  const received = channel().received();
  await goTurn(channel(), sessionId);
  const { turn } = await send(sessionId, "later");
  const unstarted = await startNow();
  await disconnect();
  await reconnect([sessionId], received, { protocolVersion: 63 });
  assert.equal((await turnOf(turn.turnId)).reason, "HostDropped");
  assert.deepEqual(
    (await turnsOf(unstarted.sessionId)).map(({ state, reason }) => [state, reason]),
    [["Failed", "HostDropped"]],
  );
});

test("the events of a subscription whose waiting turn is lost come with its next turn", async (t) => {
  const { tenant, call, channel, line, startNow, complete, disconnect, reconnect } = await openLine(t, "relisten");
  const lead = await startNow();
  await complete(await goTurn(channel(), lead.sessionId));
  const { subscription } = await planFor(call, lead.sessionId, { events: ["TurnCompleted"] });
  assert.ok(subscription);
  const crew = await startNow();
  const ran = await goTurn(channel(), crew.sessionId);
  await complete(ran);
  const wake = { type: "WakeSubscription" as const, subscriptionId: subscription.subscriptionId };
  await tenant().wakeSubscription(wake);
  await disconnect();
  line.turns.clear();
  await tenant().takeQueued();
  const back = await reconnect([lead.sessionId, crew.sessionId]);
  assert.ok((await tenant().takeQueued()).some(({ work }) => work.type === "WakeSubscription"));
  await tenant().wakeSubscription(wake);
  assert.match((await goTurn(back, lead.sessionId)).prompt, new RegExp(ran.turnId));
});

test("an event that a silent host doesn't take waits in the control plane until the listener is free", async (t) => {
  const { tenant, call, channel, startNow, complete, disconnect, reconnect } = await openLine(t, "unheard");
  const lead = await startNow();
  const leading = await goTurn(channel(), lead.sessionId);
  const { subscription } = await planFor(call, lead.sessionId, { events: ["TurnCompleted"] });
  assert.ok(subscription);
  const crew = await startNow();
  const ran = await goTurn(channel(), crew.sessionId);
  await complete(ran);
  const received = channel().received();
  await disconnect();
  await tenant().wakeSubscription({ type: "WakeSubscription", subscriptionId: subscription.subscriptionId });
  const back = await reconnect([leading.turnId], received);
  await complete(leading);
  const offer = await back.next("TurnOffer");
  assert.equal(offer.sessionId, lead.sessionId);
  assert.match(offer.prompt, new RegExp(ran.turnId));
});

for (const [address, from] of [
  ["old", {}],
  ["new", { origin: supervisorApi }],
] as const) {
  test(`a session whose waiting turn ended with its host below version 64 takes prompts and events at the ${address} address`, async (t) => {
    const { tenant, call, channel, startNow, send, complete, turnOf, disconnect, reconnect } = await openLine(
      t,
      `below-${address}`,
    );
    const lead = await startNow();
    const leading = await goTurn(channel(), lead.sessionId);
    const { turn: lost } = await send(lead.sessionId, "lost");
    const received = channel().received();
    await disconnect();
    const back = await reconnect([leading.turnId], received, { ...from, protocolVersion: 63 });
    assert.equal((await turnOf(lost.turnId)).reason, "HostDropped");
    assert.equal((await send(lead.sessionId, "again")).kind, "Sent");
    await complete(leading);
    const again = await claimTurn(back);
    assert.match(again.prompt, /again/);
    await complete(again);

    const { subscription } = await planFor(call, lead.sessionId, { events: ["TurnCompleted"] });
    assert.ok(subscription);
    await startNow();
    const ran = await claimTurn(back);
    await complete(ran);
    await tenant().wakeSubscription({ type: "WakeSubscription", subscriptionId: subscription.subscriptionId });
    const woken = await back.next("TurnOffer");
    assert.equal(woken.sessionId, lead.sessionId);
    assert.match(woken.prompt, new RegExp(ran.turnId));
  });
}

test("a follow-up that is lost before its session starts still reads failed once the session runs", async (t) => {
  const { channel, line, startNow, send, turnOf, turnsOf, disconnect, reconnect } = await openLine(t, "follow");
  const { sessionId } = await startNow();
  const { turn: lost } = await send(sessionId, "lost");
  const { turn: kept } = await send(sessionId, "kept");
  const received = channel().received();
  await disconnect();
  line.turns.delete(lost.turnId);
  const back = await reconnect([], received);
  const failed = await turnOf(lost.turnId);
  assert.deepEqual([failed.state, failed.reason], ["Failed", "HostDropped"]);
  assert.equal((await turnOf(kept.turnId)).prompt, "kept");
  assert.match((await goTurn(back, sessionId)).prompt, /prompt[\s\S]*kept/);
  const ended = await turnOf(lost.turnId);
  assert.deepEqual([ended.state, ended.reason, ended.detail], [failed.state, failed.reason, failed.detail]);
  assert.equal((await turnsOf(sessionId)).length, 3);
});

test("a host that doesn't say which turns wait in its line keeps its connection, and its next connect compares", async (t) => {
  const { channel, line, startNow, send, complete, turnOf, disconnect, reconnect } = await openLine(t, "mute");
  const { sessionId } = await startNow();
  const leading = await goTurn(channel(), sessionId);
  const { turn } = await send(sessionId, "lost");
  const received = channel().received();
  await disconnect();
  line.turns.clear();
  line.answers = false;
  const mute = await reconnect([leading.turnId], received);
  await complete(leading);
  assert.equal((await turnOf(leading.turnId)).state, "Completed");
  assert.equal((await turnOf(turn.turnId)).state, "Unknown");
  line.answers = true;
  const heard = mute.received();
  await disconnect();
  await reconnect([], heard);
  assert.equal((await turnOf(turn.turnId)).reason, "HostDropped");
});

test("a steer that a host took but never delivered goes out again when the host reconnects", async (t) => {
  const { call, channel, startNow, disconnect, reconnect } = await openLine(t, "again");
  const { sessionId } = await startNow();
  const { turnId } = await goTurn(channel(), sessionId);
  await call("steerTurn", { turnId, steer: { prompt: "left" }, now: Date.now() });
  const { steerId } = await channel().next("TurnSteer");
  await disconnect();
  const back = await reconnect([turnId]);
  const again = await back.next("TurnSteer");
  assert.deepEqual([again.turnId, again.steerId, again.prompt], [turnId, steerId, "left"]);
});

test("a wake that Tumpel sends waits for a host that reconnects, and is refused when the host is offline", async (t) => {
  const opened = await openLine(t, "rewoken");
  const { tenant, call, store, channel, start, startNow, send, complete, disconnect, reconnect } = opened;
  const { sessionId: pushed } = await startNow();
  await complete(await goTurn(channel(), pushed));
  const { sessionId: scheduled } = await startNow();
  await complete(await goTurn(channel(), scheduled));
  const { sessionId: limited } = await startNow();
  const writing = await goTurn(channel(), limited);

  const now = Date.now();
  const by = { principalId: "principal", caller: PERSON, now };
  const source = { kind: "GitHub", event: "push", conditions: [] };
  const push = {
    deliveryId: "delivery",
    fired: { kind: "Matched", prompt: "pushed", repository: "https://github.com/a/b" },
  };
  const first = [{ triggerId: "first", source, prompt: "pushed" }];
  await call("setWakeTriggers", { sessionId: pushed, wakeName: "push", triggers: first, ...by });
  await tenant().takeTold();
  const when = { kind: "At", at: new Date(now + 60_000).toISOString() };
  const later = { name: "later", source: { kind: "Schedule", when }, personaId: "persona", prompt: "scheduled" };
  await call("createTrigger", { trigger: { ...later, sessionId: scheduled }, ...by });
  const one = { perMinute: 1, burst: 1 };
  const limits = { writes: { soft: one, hard: one } };
  await mergeOwnLimits(env.DB as Parameters<typeof mergeOwnLimits>[0], "rewoken", limits, now);
  await call("setLimits", { limits, now });
  const request = await turnRequests("rewoken", limited, now, writing.turnId);
  assert.equal((await request(`/v1/crews/${limited}`, { method: "DELETE" })).status, 404);
  assert.equal((await request(`/v1/crews/${limited}`, { method: "DELETE" })).status, 429);
  await complete(writing);

  const received = channel().received();
  await disconnect();
  assert.equal((await send(pushed, "from a person")).kind, "Unplaced");
  const { fired: waits } = (await call("triggerFired", { triggerId: "first", ...push, now: Date.now() })) as Fired;
  assert.equal(waits.kind, "Sent");
  const due = await tenant().pass(60_000);
  const told = (await tenant().takeTold()).filter(({ work }) =>
    ["TriggerDue", "LimitWakeDue"].includes(work?.type ?? ""),
  );
  assert.equal(told.length, 2);
  for (const { work, dueAt } of [...told, ...told]) if (work && dueAt) await tenant().due(work, dueAt, false);
  const wakes = `SELECT json_extract(details, '$.rateLimitWakes') AS due FROM session_records WHERE session_id = '${limited}'`;
  assert.deepEqual(await store(wakes), [{ due: "[]" }]);
  const back = await reconnect([], received);
  const offers = [await back.next("TurnOffer"), await back.next("TurnOffer"), await back.next("TurnOffer")];
  const prompts = new Map(offers.map(({ sessionId, prompt }) => [sessionId, prompt]));
  assert.equal(prompts.get(pushed), "pushed");
  assert.equal(prompts.get(scheduled), "scheduled");
  assert.match(prompts.get(limited) ?? "", /hard limit for writes/);

  const { sessionId: busy } = await start({}, due);
  await goTurn(back, busy);
  const second = [{ triggerId: "second", source, prompt: "pushed" }];
  await call("setWakeTriggers", { sessionId: busy, wakeName: "push", triggers: second, ...by });
  await disconnect();
  await call("hostGone", { hostId: "rewoken", heardAt: new Date().toISOString() });
  const offline = await tenant().pass(0);
  const { fired: refused } = (await call("triggerFired", { triggerId: "second", ...push, now: offline })) as Fired;
  assert.equal(refused.kind, "Refused");
});
