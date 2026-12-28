import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { type Channel, type HostLine, type HostMessage, newLine } from "../../control-plane-test/test/channel.ts";
import { goTurn, type TurnOffer } from "../../control-plane-test/test/turns.ts";
import { CLAUDE_CODE_VERSION } from "../src/harness-catalog.ts";
import { type Address, env, harness, openTenant, planFor, RESULT, supervisorApi } from "./hosted-tenant.ts";

after(() => harness.close());

const PERSON = { kind: "Person", principalId: "principal" };
const ANSWER_MS = 3_000;
const LATE_MS = 1_500;

type Turn = { turnId: string; sessionId: string; state: string; reason?: string; prompt: string; detail?: string };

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
  const end = (id: string, reason: "HarnessExited" | "Cancelled"): HostMessage => ({
    type: "TurnFailed",
    turnId: id,
    reason,
    detail: "ended",
    failedAt: new Date().toISOString(),
  });
  await channel().send(end(turnId, "HarnessExited"));
  const ended = await turnOf(turnId);
  await channel().send(end(turnId, "HarnessExited"));
  assert.deepEqual(await turnOf(turnId), ended);
  assert.equal((await goTurn(channel(), sessionId, boxId)).turnId, next.turnId);
  for (const again of [
    end(turnId, "HarnessExited"),
    end(stopped.turnId, "Cancelled"),
    end(stopped.turnId, "Cancelled"),
  ])
    await channel().send(again);
  assert.deepEqual(await turnOf(turnId), ended);
  assert.equal((await turnOf(stopped.turnId)).reason, "Cancelled");
  assert.equal((await turnOf(next.turnId)).state, "Running");
  assert.equal((await sessionOf(sessionId)).state, "Running");
});
