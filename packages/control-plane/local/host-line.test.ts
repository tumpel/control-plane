import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { newLine } from "../../control-plane-test/test/channel.ts";
import { claimTurn, goTurn } from "../../control-plane-test/test/turns.ts";
import { CLAUDE_CODE_VERSION } from "../src/harness-catalog.ts";
import { mergeOwnLimits } from "../src/limits.ts";
import { env, harness, planFor, turnRequests } from "./hosted-tenant.ts";
import { failure, openLine, PERSON } from "./open-line.ts";

after(() => harness.close());

const ANSWER_MS = 3_000;
const LATE_MS = 1_500;
const MINUTE = 60_000;
const ONE = { perMinute: 1, burst: 1 };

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
  assert.equal((await turnOf(two.turnId)).reason, "Cancelled");
  assert.deepEqual(await store("SELECT count(*) AS lined FROM line_turns"), [{ lined: 0 }]);
});

test("a session that asks with turns of another session gets only its own", async (t) => {
  const { channel, line, startNow, send, turnOf } = await openLine(t, "foreign");
  const other = await startNow();
  const running = await goTurn(channel(), other.sessionId);
  const { turn: lined } = await send(other.sessionId, "theirs");
  const { sessionId } = await startNow();
  const waiting = [running, ...line.turns.values()].map(({ turnId, prompt }) => ({ turnId, prompt }));

  await channel().send({ type: "TurnReady", sessionId, waiting });
  const { offer, joinedTurnIds } = await channel().next("TurnGo");
  assert.deepEqual([offer.sessionId, offer.prompt, joinedTurnIds], [sessionId, "prompt", [offer.turnId]]);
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

test("a start that its host doesn't answer fails within three seconds and never runs", async (t) => {
  const line = newLine();
  const { call, store, channel } = await openLine(t, "silent", line);
  line.answers = false;
  const asked = Date.now();
  const { started } = (await call("startSession", {
    input: {
      principalId: "principal",
      startedBy: PERSON,
      hosts: [],
      harness: "ClaudeCode",
      harnessVersion: CLAUDE_CODE_VERSION,
      endpoint: "http://api.localhost",
      start: { personaId: "persona", repository: "https://github.com/a/b", prompt: "prompt" },
    },
    now: asked,
  })) as { started: { kind: string } };
  assert.ok(Date.now() - asked < ANSWER_MS + LATE_MS);
  assert.equal(started.kind, "Unplaced");
  assert.deepEqual(await store("SELECT count(*) AS lined FROM line_turns"), [{ lined: 0 }]);
  const [turnId, sessionId] = ["0190a0a0-0000-7000-8000-000000000001", "0190a0a0-0000-7000-8000-000000000002"];
  await channel().send({ type: "TurnReady", sessionId, waiting: [{ turnId, prompt: "prompt" }] });
  assert.deepEqual((await channel().next("TurnNotWanted")).turnIds, [turnId]);
});

test("a steer goes to the host at once, and a stop that its host doesn't answer is told apart", async (t) => {
  const { call, channel, line, startNow } = await openLine(t, "steered");
  const { sessionId } = await startNow();
  const { turnId } = await goTurn(channel(), sessionId);
  const { sent } = (await call("steerTurn", { turnId, steer: { prompt: "left" }, now: Date.now() })) as {
    sent: { kind: string };
  };
  assert.equal(sent.kind, "Sent");
  const { steerId, prompt } = await channel().next("TurnSteer");
  assert.equal(prompt, "left");
  await channel().send({ type: "TurnSteerDelivered", turnId, steerId });

  line.answers = false;
  const stop = { sessionId, cancelledBy: "a person", now: Date.now() };
  assert.deepEqual(await call("stopSession", stop), {
    stopped: { kind: "CancelUnspoken", turnId, host: "steered" },
  });
});

test("a steer that its host answers too late stays in the list, whether the harness reads it or not", async (t) => {
  const { call, channel, line, startNow, complete } = await openLine(t, "thawing");
  const turn = await goTurn(channel(), (await startNow()).sessionId);
  const { turnId } = turn;
  const thawed = Promise.withResolvers<void>();
  line.beforeRead = () => thawed.promise;
  const asked = Date.now();
  const sent = await call("steerTurn", { turnId, steer: { prompt: "late" }, now: asked });
  assert.ok(Date.now() - asked < ANSWER_MS + LATE_MS);
  assert.partialDeepStrictEqual(await call("listSteers", { turnId }), {
    steers: [{ prompt: "late", state: "Pending" }],
  });

  thawed.resolve();
  const { steerId } = await channel().next("TurnSteer");
  assert.deepEqual(sent, { sent: { kind: "HostSilent", host: "thawing", steerId } });
  await channel().send({ type: "TurnSteerDelivered", turnId, steerId });
  assert.partialDeepStrictEqual(await call("listSteers", { turnId }), { steers: [{ steerId, state: "Delivered" }] });

  line.answers = false;
  await call("steerTurn", { turnId, steer: { prompt: "never read" }, now: Date.now() });
  await complete(turn);
  assert.partialDeepStrictEqual(await call("listSteers", { turnId }), {
    steers: [
      { prompt: "never read", state: "TurnEnded" },
      { prompt: "late", state: "Delivered" },
    ],
  });
  const ends = { events: ["TurnCompleted"], sessionId: null, triggerId: null, afterEventId: 0 };
  assert.partialDeepStrictEqual(await call("listEvents", ends), {
    listed: { page: { events: [{ missedSteers: 1 }] } },
  });
});

test("a steer whose host reconnects before it answers goes out again with the same id", async (t) => {
  const { call, channel, line, startNow, disconnect, reconnect } = await openLine(t, "blinking");
  const { turnId } = await goTurn(channel(), (await startNow()).sessionId);
  const arrived = Promise.withResolvers<void>();
  line.beforeRead = () => {
    arrived.resolve();
    return new Promise(() => undefined);
  };
  const steering = call("steerTurn", { turnId, steer: { prompt: "left" }, now: Date.now() });
  await arrived.promise;
  await disconnect();
  const { steerId } = await (await reconnect([turnId])).next("TurnSteer");
  await channel().send({ type: "TurnSteerDelivered", turnId, steerId });
  assert.partialDeepStrictEqual(await steering, { sent: { kind: "Sent", steer: { steerId, state: "Delivered" } } });
});

test("a steer that its host takes after the turn ended is refused and counts as missed", async (t) => {
  const { call, channel, line, startNow } = await openLine(t, "ending");
  const { turnId } = await goTurn(channel(), (await startNow()).sessionId);
  const [arrived, thawed] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  line.beforeRead = () => {
    arrived.resolve();
    return thawed.promise;
  };
  const steering = call("steerTurn", { turnId, steer: { prompt: "too late" }, now: Date.now() });
  await arrived.promise;
  await channel().send(failure(turnId, "HarnessExited"));
  thawed.resolve();
  assert.deepEqual(await steering, { sent: { kind: "NotRunning", state: "Failed" } });
  assert.partialDeepStrictEqual(await call("listSteers", { turnId }), {
    steers: [{ prompt: "too late", state: "TurnEnded" }],
  });
  const ends = { events: ["TurnFailed"], sessionId: null, triggerId: null, afterEventId: 0 };
  assert.partialDeepStrictEqual(await call("listEvents", ends), {
    listed: { page: { events: [{ missedSteers: 1 }] } },
  });
});

test("a steer that its host refuses does not stay in the list", async (t) => {
  const { call, channel, line, startNow } = await openLine(t, "declining");
  const { turnId } = await goTurn(channel(), (await startNow()).sessionId);
  line.refusal = "the harness takes no steer";
  const sent = await call("steerTurn", { turnId, steer: { prompt: "left" }, now: Date.now() });
  assert.deepEqual(sent, { sent: { kind: "Unsupported", detail: "the harness takes no steer" } });
  assert.deepEqual(await call("listSteers", { turnId }), { steers: [], nextCursor: null });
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

test("a box above the plain memory budget of a host stays out of its line and is offered as before", async (t) => {
  const { channel, line, start } = await openLine(t, "large");
  await env.DB.prepare("UPDATE hosts SET memory_oversubscription_percent = 25 WHERE host_id = 'large'").run();
  const within = await start({ boxMemoryMib: 16_384 }, Date.now());
  assert.deepEqual(
    [...line.turns.values()].map(({ sessionId }) => sessionId),
    [within.sessionId],
  );
  const above = await start({ boxMemoryMib: 18_000 }, Date.now());
  assert.equal((await channel().next("TurnOffer")).sessionId, above.sessionId);
  assert.equal(line.turns.size, 1);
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

test("a stop that the host refuses still sends the host the cancel of the turn", async (t) => {
  const { call, channel, line, startNow, turnOf } = await openLine(t, "refusing");
  const { sessionId } = await startNow();
  const { turnId } = await goTurn(channel(), sessionId);
  line.refusesStops = true;
  await call("stopSession", { sessionId, cancelledBy: "a person", now: Date.now() });
  assert.equal((await channel().next("TurnCancel")).turnId, turnId);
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
    const told = (await tenant().takeTold()).find(({ work }) =>
      ["LimitWakeDue", "ResendDue"].includes(work?.type ?? ""),
    );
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

test("a turn that Tumpel sends after a refused write can be read while it waits in the line", async (t) => {
  const { call, now, sessionId, first, complete, sentAfterMinute } = await openRunning(t, "own-write");
  const limits = { writes: { soft: ONE, hard: ONE } };
  await mergeOwnLimits(env.DB as Parameters<typeof mergeOwnLimits>[0], "own-write", limits, now);
  await call("setLimits", { limits, now });
  const request = await turnRequests("own-write", sessionId, now, first.turnId);
  const write = async () => (await request(`/v1/crews/${sessionId}`, { method: "DELETE" })).status;
  assert.deepEqual([await write(), await write()], [404, 429]);
  await complete(first);
  assert.match(await sentAfterMinute([[first.turnId, "Completed"]]), /hard limit for writes/);
});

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
