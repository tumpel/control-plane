import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { type Channel, type HostLine, type HostMessage, newLine } from "../../control-plane-test/test/channel.ts";
import { claimTurn, goTurn, type TurnOffer } from "../../control-plane-test/test/turns.ts";
import { CLAUDE_CODE_VERSION } from "../src/harness-catalog.ts";
import { mergeOwnLimits } from "../src/limits.ts";
import {
  type Address,
  env,
  harness,
  openTenant,
  planFor,
  RESULT,
  supervisorApi,
  turnRequests,
} from "./hosted-tenant.ts";

after(() => harness.close());

const PERSON = { kind: "Person", principalId: "principal" };
const ANSWER_MS = 3_000;
const LATE_MS = 1_500;
const MINUTE = 60_000;
const ONE = { perMinute: 1, burst: 1 };

type Turn = { turnId: string; sessionId: string; state: string; reason?: string; prompt: string; detail?: string };

const failure = (turnId: string, reason: "Cancelled" | "HarnessExited" | "StorageFailed"): HostMessage => ({
  type: "TurnFailed",
  turnId,
  reason,
  detail: "ended",
  failedAt: new Date().toISOString(),
});

const openLine = async (t: TestContext, id: string, line: HostLine = newLine()) => {
  const opened = await openTenant(id, [id]);
  const { call, connect, start } = opened;
  let channel = await connect(id, [], 0, { origin: supervisorApi, line });
  t.after(() => channel.close());
  const turnOf = async (turnId: string) => ((await call("getTurn", { turnId })) as { turn: Turn }).turn;
  const turnsOf = async (sessionId: string) =>
    ((await call("listTurns", { sessionId, limit: 50 })) as { turns: Turn[] }).turns;
  const send = async (sessionId: string, prompt: string) => {
    const input = { sessionId, send: { prompt }, caller: PERSON, hosts: [], now: Date.now() };
    return ((await call("sendTurn", input)) as { sent: { kind: string; turn: Turn } }).sent;
  };
  const complete = async ({ turnId }: TurnOffer): Promise<void> => {
    await channel.send({ type: "TurnLines", turnId, firstLineSeq: 1, lines: [RESULT] });
    await channel.send({ type: "TurnComplete", turnId, lastLineSeq: 1, completedAt: new Date().toISOString() });
    const { snapshotId, storageKey } = await channel.next("SnapshotRequest");
    await env.STORE.put(storageKey, "snapshot");
    await channel.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
  };
  return {
    ...opened,
    line,
    turnOf,
    turnsOf,
    send,
    complete,
    channel: () => channel,
    waitingTurns: async () => {
      const { items } = (await call("listSessionStatuses", { limit: 50 })) as { items: { waitingTurns: number }[] };
      return items.map((status) => status.waitingTurns);
    },
    startNow: () => start({}, Date.now()),
    cancel: async (turnId: string) =>
      (await call("cancelTurn", { turnId, cancelledBy: "a person", now: Date.now() })) as {
        cancelled: { kind: string };
      },
    disconnect: async (): Promise<void> => {
      channel.close();
      await env.HOST.getByName(id).untilClosed();
    },
    reconnect: async (
      held: string[] = [],
      received = channel.received(),
      address: Address = { origin: supervisorApi },
    ): Promise<Channel> => {
      channel = await connect(id, held, received, { ...address, line });
      return channel;
    },
  };
};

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

test("a steer goes to the host at once, and a host that gives no answer is told apart", async (t) => {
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
  const unread = await call("steerTurn", { turnId, steer: { prompt: "right" }, now: Date.now() });
  assert.deepEqual(unread, { sent: { kind: "HostSilent", host: "steered" } });
  const stop = { sessionId, cancelledBy: "a person", now: Date.now() };
  assert.deepEqual(await call("stopSession", stop), {
    stopped: { kind: "CancelUnspoken", turnId, host: "steered" },
  });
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

const openRunning = async (t: TestContext, id: string) => {
  const opened = await openLine(t, id);
  const { tenant, channel, start, turnsOf, sessionOf } = opened;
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
    assert.ok(told?.work);
    await tenant().due(told.work, false);
    const { turnId, prompt } = await channel().next("TurnStart");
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
