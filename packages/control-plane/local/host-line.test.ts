import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { claimTurn, goTurn } from "../../control-plane-test/test/turns.ts";
import { env, harness, planFor } from "./hosted-tenant.ts";
import { failure, openLine, PERSON } from "./open-line.ts";

after(() => harness.close());

const ANSWER_MS = 3_000;
const LATE_MS = 1_500;
const MINUTE = 60_000;

test("prompts for a busy session wait on its host and run as one", async (t) => {
  const { store, channel, startNow, send, complete, turnOf, turnsOf, waitingTurns } = await openLine(t, "busy");
  const { sessionId } = await startNow();
  const first = await goTurn(channel(), sessionId);
  assert.equal(first.prompt, "prompt");
  assert.equal((await turnOf(first.turnId)).state, "Running");
  assert.equal((await send(sessionId, "one")).kind, "Sent");
  const { turn: two } = await send(sessionId, "two");
  assert.equal((await turnOf(two.turnId)).prompt, "two");
  assert.deepEqual(await store("SELECT count(*) AS lined FROM line_turns"), [{ lined: 2 }]);
  assert.deepEqual(await waitingTurns(), [2]);
  await channel().ready(sessionId, first.boxId);
  await complete(first);
  assert.equal((await turnsOf(sessionId)).length, 3);

  const both = (await channel().next("TurnGo")).offer;
  assert.match(both.prompt, /one[\s\S]*two/);
  assert.equal(both.boxId, first.boxId);
  assert.equal((await turnOf(both.turnId)).state, "Running");
  const folded = await turnOf(two.turnId);
  assert.deepEqual([folded.reason, folded.foldedInto, folded.cancelledBy], ["Cancelled", both.turnId, undefined]);
  assert.deepEqual(await store("SELECT count(*) AS lined FROM line_turns"), [{ lined: 0 }]);
});

test("a session that asks with turns of another session is refused, and gets its own when it asks for that", async (t) => {
  const { channel, line, startNow, send, turnOf } = await openLine(t, "foreign");
  const other = await startNow();
  const running = await goTurn(channel(), other.sessionId);
  const { turn: lined } = await send(other.sessionId, "theirs");
  const { sessionId } = await startNow();
  const waiting = [running, ...line.turns.values()].map(({ turnId, prompt }) => ({ turnId, prompt }));

  await assert.rejects(channel().send({ type: "TurnReady", sessionId, waiting }), /are not of session/);
  await goTurn(channel(), sessionId);
  assert.equal((await turnOf(lined.turnId)).state, "Offered");
});

test("a waiting turn that is stopped leaves the line of its host with its prompt stored", async (t) => {
  const { channel, line, startNow, send, cancel, turnOf } = await openLine(t, "left");
  const { sessionId } = await startNow();
  await goTurn(channel(), sessionId);
  const { turn } = await send(sessionId, "later");
  assert.equal((await cancel(turn.turnId)).cancelled.kind, "Cancelled");
  await channel().next("TurnStop");
  assert.equal(line.turns.size, 0);
  assert.equal((await turnOf(turn.turnId)).prompt, "later");
});

test("a turn that a person or another session's turn cancelled says who did, whether it ran, waited or was the start", async (t) => {
  const { call, channel, startNow, send, cancel, turnOf, ended } = await openLine(t, "callers");
  const { sessionId } = await startNow();
  const running = await goTurn(channel(), sessionId);
  const byTurn = { kind: "Turn", sessionId: "foreman", turnId: "wake" };
  const { turn: dropped } = await send(sessionId, "dropped");
  const { turn: waiting } = await send(sessionId, "waiting");
  await cancel(dropped.turnId, byTurn);
  const stop = { sessionId, cancelledBy: "a person", caller: PERSON, now: Date.now() };
  await Promise.all([call("stopSession", stop), channel().next("TurnStop")]);
  await ended(running.turnId);
  const callers = await Promise.all([dropped, waiting, running].map(async ({ turnId }) => turnOf(turnId)));
  assert.deepEqual(
    callers.map(({ reason, cancelledBy }) => [reason, cancelledBy]),
    [
      ["Cancelled", byTurn],
      ["Cancelled", PERSON],
      ["Cancelled", PERSON],
    ],
  );

  const start = await startNow();
  const { turns } = (await call("listTurns", { sessionId: start.sessionId, limit: 1 })) as {
    turns: { turnId: string }[];
  };
  const { cancelled } = await cancel(turns[0]?.turnId ?? "", byTurn);
  assert.deepEqual((cancelled as { turn?: { cancelledBy: object } }).turn?.cancelledBy, byTurn);
});

test("cancelling the first turn of a session that waits ends the start", async (t) => {
  const { channel, line, startNow, cancel, turnsOf, sessionOf } = await openLine(t, "unstarted");
  const { sessionId } = await startNow();
  const [first] = await turnsOf(sessionId);
  assert.ok(first);
  assert.equal((await cancel(first.turnId)).cancelled.kind, "Cancelled");
  assert.equal(await sessionOf(sessionId), null);
  await channel().next("TurnStop");
  assert.equal(line.turns.size, 0);
});

test("a host that is revoked ends the turns in its line with their prompts", async (t) => {
  const { call, channel, startNow, send, turnOf } = await openLine(t, "emptied");
  const { sessionId } = await startNow();
  await goTurn(channel(), sessionId);
  const { turn } = await send(sessionId, "later");
  await call("revokeHost", {
    hostId: "emptied",
    hostName: "emptied",
    drainUntil: Date.now() + 60_000,
    alreadyRevoked: false,
  });
  const ended = await turnOf(turn.turnId);
  assert.deepEqual([ended.state, ended.reason, ended.prompt], ["Failed", "HostRevoked", "later"]);
});

test("the events of a subscription wait in the line and arrive when their turn runs", async (t) => {
  const { tenant, call, channel, startNow, complete, line } = await openLine(t, "listening");
  const lead = await startNow();
  await complete(await goTurn(channel(), lead.sessionId));
  const { subscription } = await planFor(call, lead.sessionId, { events: ["TurnCompleted"] });
  assert.ok(subscription);
  const crew = await startNow();
  const ran = await goTurn(channel(), crew.sessionId);
  await complete(ran);
  await tenant().wakeSubscription({ type: "WakeSubscription", subscriptionId: subscription.subscriptionId });
  await tenant().wakeSubscription({ type: "WakeSubscription", subscriptionId: subscription.subscriptionId });
  assert.equal(line.turns.size, 1);
  assert.match((await goTurn(channel(), lead.sessionId, lead.sessionId)).prompt, new RegExp(ran.turnId));
});

test("the same end of a turn a second time changes nothing, also when the next turn runs", async (t) => {
  const { channel, startNow, send, cancel, turnOf, sessionOf } = await openLine(t, "repeated");
  const { sessionId } = await startNow();
  const { turnId, boxId } = await goTurn(channel(), sessionId);
  const { turn: next } = await send(sessionId, "next");
  const { turn: stopped } = await send(sessionId, "stopped");
  await cancel(stopped.turnId);
  await channel().send(failure(turnId, "HarnessExited"));
  const ended = await turnOf(turnId);
  await channel().send(failure(turnId, "HarnessExited"));
  assert.deepEqual(await turnOf(turnId), ended);
  assert.equal((await goTurn(channel(), sessionId, boxId)).turnId, next.turnId);
  for (const again of [
    failure(turnId, "HarnessExited"),
    failure(stopped.turnId, "Cancelled"),
    failure(stopped.turnId, "Cancelled"),
  ])
    await channel().send(again);
  assert.deepEqual(await turnOf(turnId), ended);
  assert.equal((await turnOf(stopped.turnId)).reason, "Cancelled");
  assert.equal((await turnOf(next.turnId)).state, "Running");
  assert.equal((await sessionOf(sessionId)).state, "Running");
});

test("a waiting turn that its host reports failed ends with the host's reason", async (t) => {
  const { store, channel, startNow, send, turnOf, turnsOf, sessionOf } = await openLine(t, "damaged");
  const running = await startNow();
  await goTurn(channel(), running.sessionId);
  const { turn } = await send(running.sessionId, "later");
  const { sessionId } = await startNow();
  const [first] = await turnsOf(sessionId);
  assert.ok(first);
  const { turn: second } = await send(sessionId, "second");
  await channel().send(failure(second.turnId, "StorageFailed"));
  assert.deepEqual(
    (await turnsOf(sessionId)).map(({ turnId, state }) => [turnId, state]),
    [
      [second.turnId, "Failed"],
      [first.turnId, "Offered"],
    ],
  );
  assert.equal((await turnOf(second.turnId)).reason, "StorageFailed");
  for (const turnId of [turn.turnId, first.turnId, first.turnId])
    await channel().send(failure(turnId, "StorageFailed"));
  assert.equal((await turnOf(turn.turnId)).reason, "StorageFailed");
  assert.equal((await turnOf(first.turnId)).reason, "StorageFailed");
  assert.equal((await sessionOf(running.sessionId)).state, "Running");
  assert.deepEqual(await store("SELECT count(*) AS lined FROM line_turns"), [{ lined: 0 }]);
});

test("a box above the plain memory budget of a host is offered once the host has room for it", async (t) => {
  const { channel, store, start } = await openLine(t, "large");
  await env.DB.prepare("UPDATE hosts SET memory_oversubscription_percent = 25 WHERE host_id = 'large'").run();
  const within = await start({ boxMemoryMib: 16_384 }, Date.now());
  assert.equal((await channel().next("TurnStart")).sessionId, within.sessionId);
  const above = await start({ boxMemoryMib: 18_000 }, Date.now());
  assert.equal((await channel().next("TurnStart")).sessionId, above.sessionId);
  assert.deepEqual(await store("SELECT session_id AS sessionId FROM line_turns"), [{ sessionId: within.sessionId }]);
});

test("a prompt that its host refuses comes back with the reason of the host", async (t) => {
  const { store, call, channel, line, startNow, send } = await openLine(t, "full");
  const { sessionId } = await startNow();
  await goTurn(channel(), sessionId);
  line.refusal = "this host cannot write its line; free disk on the host";
  assert.equal((await send(sessionId, "later")).kind, "Unplaced");
  const filter = { events: ["StartRefused"], sessionId: null, triggerId: null, afterEventId: 0 };
  const { listed } = (await call("listEvents", filter)) as {
    listed: { page: { events: { event: string; refusal?: { detail: string } }[] } };
  };
  assert.equal(
    listed.page.events.find(({ event }) => event === "StartRefused")?.refusal?.detail,
    "host full did not take the prompt, so it does not run: this host cannot write its line; free disk on the host",
  );
  assert.deepEqual(await store("SELECT count(*) AS lined FROM line_turns"), [{ lined: 0 }]);
});

test("a stop ends within three seconds when its host goes silent halfway", async (t) => {
  const { call, channel, line, startNow, send, turnOf } = await openLine(t, "halfway");
  const { sessionId } = await startNow();
  await goTurn(channel(), sessionId);
  const { turn } = await send(sessionId, "later");
  const silent = channel()
    .next("TurnStop")
    .then(() => {
      line.answers = false;
    });
  const asked = Date.now() - 2_000;
  await call("stopSession", { sessionId, cancelledBy: "a person", now: asked });
  assert.ok(Date.now() - asked < ANSWER_MS + LATE_MS);
  await silent;
  assert.equal((await turnOf(turn.turnId)).reason, "Cancelled");
});

test("a stop out of time doesn't take the time of another stop on its host", async (t) => {
  const { call, channel, line, startNow, send, turnOf } = await openLine(t, "apart");
  const { sessionId } = await startNow();
  await goTurn(channel(), sessionId);
  const { turn: late } = await send(sessionId, "late");
  const { turn: timely } = await send(sessionId, "timely");
  const cancel = (turnId: string, now: number) => call("cancelTurn", { turnId, cancelledBy: "a person", now });
  await Promise.all([cancel(late.turnId, Date.now() - 2 * ANSWER_MS), cancel(timely.turnId, Date.now())]);
  await channel().next("TurnStop");
  assert.deepEqual([...line.turns.keys()], [late.turnId]);
  assert.equal((await turnOf(timely.turnId)).prompt, "timely");
});

test("a stop that the host refuses still ends the turn", async (t) => {
  const { call, channel, line, startNow, turnOf } = await openLine(t, "refusing");
  const { sessionId } = await startNow();
  const { turnId } = await goTurn(channel(), sessionId);
  line.refusesStops = true;
  await call("stopSession", { sessionId, cancelledBy: "a person", now: Date.now() });
  assert.deepEqual((await channel().next("TurnStop")).turnIds, [turnId]);
  assert.equal((await turnOf(turnId)).reason, "Cancelled");
});

const openRunning = async (t: TestContext, id: string) => {
  const opened = await openLine(t, id);
  const { tenant, channel, start, turnOf, turnsOf, sessionOf } = opened;
  const now = await tenant().pass(0);
  const { sessionId } = await start({}, now);
  const first = await goTurn(channel(), sessionId);
  await channel().next("TurnStart");
  const sentAfterMinute = async (ended: string[][]): Promise<string> => {
    await tenant().pass(MINUTE);
    await channel().beat({ sessionIds: [sessionId], turnIds: [] });
    const told = (await tenant().takeTold()).find(({ work }) => work?.type === "ResendDue");
    assert.ok(told?.work && told.dueAt);
    await tenant().due(told.work, told.dueAt, false);
    const { turnId, prompt } = await channel().next("TurnStart");
    assert.equal((await turnOf(turnId)).sender, undefined);
    const turns = (await turnsOf(sessionId)).map((turn) => [turn.turnId, turn.state]);
    assert.deepEqual(turns, [[turnId, "Offered"], ...ended]);
    assert.equal((await sessionOf(sessionId)).state, "Idle");
    assert.equal((await goTurn(channel(), sessionId, first.boxId)).prompt, prompt);
    return prompt;
  };
  return { ...opened, now, sessionId, first, sentAfterMinute };
};

test("a turn that tells of refused wake-up triggers can be read while it waits in the line to go again", async (t) => {
  const { call, channel, now, sessionId, first, sentAfterMinute } = await openRunning(t, "own-notice");
  const caller = { kind: "Turn", principalId: "principal", sessionId, turnId: first.turnId };
  const set = async (wakeName: string): Promise<string> => {
    const triggers = Array.from({ length: 10 }, (_, at) => ({
      source: { kind: "GitHub", event: "status", conditions: [] },
      prompt: "look",
      triggerId: `${wakeName}-${at}`,
    }));
    const input = { sessionId, wakeName, triggers, principalId: "principal", caller, now };
    return ((await call("setWakeTriggers", input)) as { set: { kind: string } }).set.kind;
  };
  for (const wakeName of ["one", "two", "three"]) assert.equal(await set(wakeName), "Set");
  assert.equal(await set("four"), "LimitReached");
  await channel().send(failure(first.turnId, "HarnessExited"));
  const notice = await claimTurn(channel());
  await channel().send({
    type: "TurnFailed",
    turnId: notice.turnId,
    reason: "PlanLimitReached",
    detail: "ended",
    failedAt: new Date(now).toISOString(),
    resetsAt: new Date(now + MINUTE).toISOString(),
  });
  const ended = [notice, first].map(({ turnId }) => [turnId, "Failed"]);
  assert.equal(await sentAfterMinute(ended), notice.prompt);
});
