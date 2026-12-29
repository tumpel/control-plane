import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { claimTurn, goTurn } from "../../control-plane-test/test/turns.ts";
import { harness, planFor } from "./hosted-tenant.ts";
import { failure, openLine, PERSON } from "./open-line.ts";

type Fired = { fired: { kind: string } };

after(() => harness.close());

test("a waiting turn keeps its place while its host is gone, and the same question gets the same answer", async (t) => {
  const { startNow, turnOf, sessionOf, waitingTurns, disconnect, reconnect } = await openLine(t, "away");
  const { sessionId } = await startNow();
  disconnect();
  assert.deepEqual(await waitingTurns(), [0]);
  const back = await reconnect();
  const offer = await goTurn(back, sessionId);
  assert.equal((await turnOf(offer.turnId)).state, "Running");
  disconnect();
  const again = await reconnect([offer.turnId]);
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
  disconnect();
  assert.match((await turnOf(turn.turnId)).prompt, /^This prompt waits on host stopped, which doesn't answer now$/);
  assert.equal((await cancel(turn.turnId)).cancelled.kind, "Cancelled");
  assert.equal((await turnOf(turn.turnId)).reason, "Cancelled");

  const back = await reconnect([sessionId]);
  await back.ready(sessionId);
  assert.deepEqual((await back.next("TurnNotWanted")).turnIds, [turn.turnId]);
  assert.equal((await turnOf(turn.turnId)).prompt, "later");
});

test("a waiting turn that its host lost ends when the host connects, and the others keep their place", async (t) => {
  const { channel, line, startNow, send, turnOf, ended: endOf, disconnect, reconnect } = await openLine(t, "lossy");
  const { sessionId } = await startNow();
  await goTurn(channel(), sessionId);
  const { turn: kept } = await send(sessionId, "kept");
  const { turn: lost } = await send(sessionId, "lost");
  disconnect();
  line.turns.delete(lost.turnId);
  const back = await reconnect([sessionId]);
  const ended = await endOf(lost.turnId);
  assert.deepEqual([ended.state, ended.reason], ["Failed", "HostDropped"]);
  assert.match(ended.detail ?? "", /came back without this turn/);
  assert.equal((await turnOf(kept.turnId)).prompt, "kept");
  await back.send(failure(lost.turnId, "StorageFailed"));
  assert.equal((await turnOf(lost.turnId)).reason, "HostDropped");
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
  disconnect();
  line.turns.clear();
  await tenant().takeQueued();
  const back = await reconnect([lead.sessionId, crew.sessionId]);
  const wakes = async () => (await tenant().takeQueued()).some(({ work }) => work.type === "WakeSubscription");
  while (!(await wakes())) await pause(50);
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
  disconnect();
  await tenant().wakeSubscription({ type: "WakeSubscription", subscriptionId: subscription.subscriptionId });
  const back = await reconnect([leading.turnId]);
  await complete(leading);
  const offer = await claimTurn(back);
  assert.equal(offer.sessionId, lead.sessionId);
  assert.match(offer.prompt, new RegExp(ran.turnId));
});

test("a follow-up that is lost before its session starts still reads failed once the session runs", async (t) => {
  const { line, startNow, send, turnOf, ended: endOf, turnsOf, disconnect, reconnect } = await openLine(t, "follow");
  const { sessionId } = await startNow();
  const { turn: lost } = await send(sessionId, "lost");
  const { turn: kept } = await send(sessionId, "kept");
  disconnect();
  line.turns.delete(lost.turnId);
  const back = await reconnect([]);
  const failed = await endOf(lost.turnId);
  assert.deepEqual([failed.state, failed.reason], ["Failed", "HostDropped"]);
  assert.equal((await turnOf(kept.turnId)).prompt, "kept");
  assert.match((await goTurn(back, sessionId)).prompt, /prompt[\s\S]*kept/);
  const ended = await turnOf(lost.turnId);
  assert.deepEqual([ended.state, ended.reason, ended.detail], [failed.state, failed.reason, failed.detail]);
  assert.equal((await turnsOf(sessionId)).length, 3);
});

test("a host that doesn't say which turns wait in its line keeps its connection, and its next connect compares", async (t) => {
  const { channel, line, startNow, send, complete, turnOf, ended, disconnect, reconnect } = await openLine(t, "mute");
  const { sessionId } = await startNow();
  const leading = await goTurn(channel(), sessionId);
  const { turn } = await send(sessionId, "lost");
  disconnect();
  line.turns.clear();
  line.answers = false;
  await reconnect([leading.turnId]);
  await complete(leading);
  assert.equal((await turnOf(leading.turnId)).state, "Completed");
  assert.equal((await turnOf(turn.turnId)).state, "Unknown");
  line.answers = true;
  disconnect();
  await reconnect([]);
  assert.equal((await ended(turn.turnId)).reason, "HostDropped");
});

test("a steer that a host took but never delivered goes out again when the host reconnects", async (t) => {
  const { call, channel, startNow, disconnect, reconnect } = await openLine(t, "again");
  const { sessionId } = await startNow();
  const { turnId } = await goTurn(channel(), sessionId);
  await call("steerTurn", { turnId, steer: { prompt: "left" }, now: Date.now() });
  const { steerId } = await channel().next("TurnSteer");
  disconnect();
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
  const wakeAt = new Date(now + 60_000).toISOString();
  const limitWake = {
    wakeAt,
    action: "DELETE /v1/crews/{crewId}",
    refusedAt: new Date(now).toISOString(),
    attempts: 0,
  };
  await store(
    `UPDATE session_records SET details = json_set(details, '$.rateLimitWakes', json('${JSON.stringify([limitWake])}'))
     WHERE session_id = '${limited}'`,
  );
  await complete(writing);

  disconnect();
  assert.equal((await send(pushed, "from a person")).kind, "Unplaced");
  const { fired: waits } = (await call("triggerFired", { triggerId: "first", ...push, now: Date.now() })) as Fired;
  assert.equal(waits.kind, "Sent");
  const due = await tenant().pass(60_000);
  await channel().beat({ sessionIds: [pushed, scheduled, limited], turnIds: [] });
  const told = (await tenant().takeTold()).filter(({ work }) => work?.type === "TriggerDue");
  assert.equal(told.length, 1);
  const wakes = [...told, { work: { type: "LimitWakeDue", sessionId: limited } as const, dueAt: wakeAt }];
  for (const { work, dueAt } of [...wakes, ...wakes]) if (work && dueAt) await tenant().due(work, dueAt, false);
  const left = `SELECT json_extract(details, '$.rateLimitWakes') AS due FROM session_records WHERE session_id = '${limited}'`;
  assert.deepEqual(await store(left), [{ due: "[]" }]);
  const back = await reconnect([]);
  await back.beat({ sessionIds: [], turnIds: [] });
  const offers = [await claimTurn(back), await claimTurn(back), await claimTurn(back)];
  const prompts = new Map(offers.map(({ sessionId, prompt }) => [sessionId, prompt]));
  assert.equal(prompts.get(pushed), "pushed");
  assert.equal(prompts.get(scheduled), "scheduled");
  assert.match(prompts.get(limited) ?? "", /hard limit for writes/);

  const { sessionId: busy } = await start({}, due);
  await goTurn(back, busy);
  const second = [{ triggerId: "second", source, prompt: "pushed" }];
  await call("setWakeTriggers", { sessionId: busy, wakeName: "push", triggers: second, ...by });
  disconnect();
  const offline = await tenant().pass(60_000);
  const { fired: refused } = (await call("triggerFired", { triggerId: "second", ...push, now: offline })) as Fired;
  assert.equal(refused.kind, "Refused");
});
