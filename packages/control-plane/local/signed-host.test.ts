import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { type HostMessage, newLine } from "../../control-plane-test/test/channel.ts";
import { completeTurn, goTurn } from "../../control-plane-test/test/turns.ts";
import {
  env,
  harness,
  personRequests,
  planFor,
  RESULT,
  REVOKED_HOSTS,
  refuseRevokes,
  sendLast,
  until,
} from "./hosted-tenant.ts";
import { openSigned, storeSnapshot } from "./signed-tenant.ts";

after(() => harness.close());

const MINUTE_MS = 60_000;

test("a session runs from its first turn to its teardown while every message comes twice", async () => {
  const { dial, startNow, send, call, turnOf, stateOf, store } = await openSigned("twice");
  const host = await dial();
  const { sessionId } = await startNow();
  const first = await goTurn(host, sessionId);
  await send(sessionId, "one");
  await send(sessionId, "two");
  await completeTurn(first, host);
  await host.ready(sessionId, first.boxId);
  await storeSnapshot(host);
  const both = (await host.next("TurnGo")).offer;
  assert.deepEqual([(await turnOf(first.turnId)).state, await stateOf(sessionId)], ["Completed", "Running"]);
  assert.match(both.prompt, /one[\s\S]*two/);
  await completeTurn(both, host);
  await storeSnapshot(host);
  await call("stopSession", { sessionId, cancelledBy: null, now: Date.now() });
  const { boxId } = await host.next("BoxTeardown");
  await host.beat({ sessionIds: [sessionId], turnIds: [] });
  assert.deepEqual(
    host.standing?.().openOrders.map(({ type }) => type),
    ["BoxTeardown"],
  );
  await host.send({ type: "BoxGone", sessionId, boxId });
  await host.beat({ sessionIds: [], turnIds: [] });
  assert.deepEqual(host.standing?.().openOrders, []);
  assert.equal(await stateOf(sessionId), "Stopped");
  assert.deepEqual(await store("SELECT state, line_count AS lines FROM turn_records ORDER BY created_at"), [
    { state: "Completed", lines: 1 },
    { state: "Completed", lines: 1 },
    { state: "Failed", lines: 0 },
  ]);
});

test("a turn that is stopped while its row is made goes to no host", async () => {
  const { tenant, dial, startNow, call, turnOf } = await openSigned("withdraws");
  const host = await dial();
  const { sessionId } = await startNow();
  await tenant().hold("Row");
  const ready = host.ready(sessionId);
  await tenant().reached();
  await call("stopSession", { sessionId, cancelledBy: "a person", now: Date.now() });
  await tenant().release();
  await ready;
  const { turnIds } = await host.next("TurnNotWanted");
  assert.deepEqual(await Promise.all(turnIds.map(async (turnId) => (await turnOf(turnId)).state)), ["Failed"]);
});

test("a message about what is on another host is refused and changes nothing", async () => {
  const { dial, startNow, store } = await openSigned("mine", ["mine", "other"]);
  const [mine, other] = [await dial("mine"), await dial("other")];
  const { sessionId } = await startNow();
  const [{ host_id }] = (await store("SELECT host_id FROM line_turns")) as [{ host_id: string }];
  const [host, stranger] = host_id === "mine" ? [mine, other] : [other, mine];
  const { turnId, boxId, prompt } = await goTurn(host, sessionId);
  await startNow();
  const [own] = (await store("SELECT turn_id, host_id FROM line_turns")) as [{ turn_id: string; host_id: string }];
  const pulls = { type: "TurnReady" as const, sessionId, waiting: [{ turnId: own.turn_id, prompt }] };
  const everything = () => store("SELECT * FROM turn_records JOIN session_records USING (session_id)");
  const before = await everything();
  const now = new Date().toISOString();
  const messages: HostMessage[] = [
    { type: "TurnLines", turnId, firstLineSeq: 1, lines: [RESULT] },
    { type: "TurnComplete", turnId, lastLineSeq: 0, completedAt: now },
    { type: "TurnFailed", turnId, reason: "HarnessExited", detail: "ended", failedAt: now },
    { type: "RestoreChunks", turnId, part: 0, chunks: [] },
    { type: "BoxGone", sessionId, boxId },
  ];
  for (const message of messages)
    await assert.rejects(stranger.send(message), /messages got 422.*InvalidRequest/, message.type);
  await assert.rejects((own.host_id === "mine" ? mine : other).send(pulls), /messages got 422.*InvalidRequest/);
  await stranger.send({ type: "TurnReady", sessionId, waiting: [{ turnId, prompt: "changed" }] });
  assert.deepEqual((await stranger.next("TurnNotWanted")).turnIds, [turnId]);
  assert.deepEqual(await everything(), before);
});

test("a running turn is dropped by two reports in a row that were made after its question", async () => {
  const { dial, startNow, turnOf, store } = await openSigned("dropped");
  const host = await dial();
  const { sessionId } = await startNow();
  const { turnId } = await goTurn(host, sessionId);
  const [{ ready_at }] = (await store("SELECT ready_at FROM turn_records")) as [{ ready_at: number }];
  const none = { sessionIds: [], turnIds: [] };
  await store(`UPDATE turn_records SET ready_at = ${Date.now() + MINUTE_MS}`);
  await host.beat(none);
  await host.beat(none);
  assert.equal((await turnOf(turnId)).state, "Running");
  await store(`UPDATE turn_records SET ready_at = ${ready_at}`);
  await host.beat(none);
  await host.beat({ sessionIds: [sessionId], turnIds: [turnId] });
  await host.beat(none);
  assert.equal((await turnOf(turnId)).state, "Running");
  await host.beat(none);
  const { state, reason } = (await turnOf(turnId)) as { state: string; reason?: string };
  assert.deepEqual([state, reason], ["Failed", "BoxLost"]);
});

test("a start that waited for a host goes to its line, and a host is online for thirty seconds after a report", async () => {
  const { dial, startNow, call, store } = await openSigned("waited");
  const { sessionId } = await startNow();
  const host = await dial();
  await host.beat({ sessionIds: [], turnIds: [] });
  assert.equal((await host.next("TurnStart")).sessionId, sessionId);
  assert.equal((await goTurn(host, sessionId)).prompt, "prompt");

  const present = async () =>
    ((await call("listHostUsage", {})) as { usage: { present: boolean }[] }).usage[0]?.present;
  assert.equal(await present(), true);
  await store(`UPDATE host_reports SET heard_at = ${Date.now() - MINUTE_MS / 2}`);
  assert.equal(await present(), false);
  await host.beat({ sessionIds: [], turnIds: [] });
  assert.equal(await present(), true);
});

test("a revoked host signs in while its tenant has a time for it to finish on record, and never after", async () => {
  const [finishes = "", loses = ""] = REVOKED_HOSTS;
  const revoked = async (id: string) => {
    const opened = await openSigned(id);
    const host = await opened.dial();
    const { sessionId } = await opened.startNow();
    const offer = await goTurn(host, sessionId);
    const request = await personRequests(id);
    await opened.tenant().hold("Revoked");
    const answer = request(`/v1/hosts/${id}/revoke`, { method: "POST" });
    await opened.tenant().reached();
    const reported = host.beat({ sessionIds: [sessionId], turnIds: [offer.turnId] });
    await Promise.race([reported, pause(500)]);
    await opened.tenant().release();
    await reported;
    assert.equal((await answer).status, 200);
    return { ...opened, host, sessionId, offer };
  };
  const none = { sessionIds: [], turnIds: [] };

  const { host, sessionId, offer, stateOf, turnOf, store } = await revoked(finishes);
  await refuseRevokes(finishes);
  await completeTurn(offer, host);
  await storeSnapshot(host);
  await host.beat({ sessionIds: [sessionId], turnIds: [] });
  const { boxId } = await host.next("BoxTeardown");
  await sendLast(host, { type: "BoxGone", sessionId, boxId });
  await until("the end of the drain", async () => (await store("SELECT host_id FROM host_drains")).length === 0);
  assert.deepEqual([(await turnOf(offer.turnId)).state, await stateOf(sessionId)], ["Completed", "Stopped"]);
  await assert.rejects(host.beat(none), /heartbeat got 403.*HostRevoked/);

  const lost = await revoked(loses);
  await lost.store("DELETE FROM host_drains");
  await assert.rejects(lost.host.beat(none), /heartbeat got 403.*HostRevoked/);
});

test("a revoke and a delete that the central database refuses leave the host at work", async () => {
  const [, , id = ""] = REVOKED_HOSTS;
  const { tenant, dial, startNow, turnOf, store } = await openSigned(id);
  const host = await dial();
  const { sessionId } = await startNow();
  const first = await goTurn(host, sessionId);
  await refuseRevokes(id);
  const request = await personRequests(id);
  await tenant().hold("Revoking");
  const revoke = request(`/v1/hosts/${id}/revoke`, { method: "POST" });
  await tenant().reached();
  await host.beat({ sessionIds: [sessionId], turnIds: [first.turnId] });
  const remove = request(`/v1/hosts/${id}`, { method: "DELETE" });
  await until("the shorter drain", async () => {
    const [drain] = (await store("SELECT revoke_at AS revokeAt FROM host_drains")) as { revokeAt: number }[];
    return drain !== undefined && drain.revokeAt <= Date.now();
  });
  await tenant().release();
  assert.deepEqual([(await revoke).status, (await remove).status], [500, 500]);
  assert.deepEqual(await store("SELECT * FROM host_drains"), []);
  await completeTurn(first, host);
  await storeSnapshot(host);
  const second = await goTurn(host, (await startNow()).sessionId);
  const states = [(await turnOf(first.turnId)).state, (await turnOf(second.turnId)).state];
  assert.deepEqual(states, ["Completed", "Running"]);
});

test("a snapshot that still waits on the disk of a host that restarts is stored, and only a lost one fails", async () => {
  const { dial, startNow, turnOf, stateOf } = await openSigned("restarted");
  const endedAfter = async (answersFirst: boolean) => {
    const host = await dial();
    const { sessionId } = await startNow();
    const offer = await goTurn(host, sessionId);
    await completeTurn(offer, host);
    const { snapshotId, storageKey } = await host.next("SnapshotRequest");
    await env.STORE.put(storageKey, "snapshot");
    await host.beat({ sessionIds: [], turnIds: [] });
    assert.deepEqual(
      host.standing?.().holds.map(({ boxId }) => boxId),
      [offer.boxId],
    );
    if (answersFirst) await host.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
    await host.send({ type: "BoxGone", sessionId, boxId: offer.boxId });
    const { state, reason } = await turnOf(offer.turnId);
    return [state, reason, await stateOf(sessionId)];
  };
  assert.deepEqual(await endedAfter(true), ["Completed", undefined, "Stopped"]);
  assert.deepEqual(await endedAfter(false), ["Failed", "SnapshotNotStored", "Stopped"]);
});

test("steers that a host misses without its orders socket go out again oldest first, with the same ids, when it opens", async () => {
  const { dial, startNow, call } = await openSigned("resteered");
  const host = await dial();
  const { turnId } = await goTurn(host, (await startNow()).sessionId);
  host.close();
  const left = await call("steerTurn", { turnId, steer: { prompt: "left" }, now: Date.now() });
  const right = await call("steerTurn", { turnId, steer: { prompt: "right" }, now: Date.now() });
  host.reopen?.();
  const [first, second] = [await host.next("TurnSteer"), await host.next("TurnSteer")];
  assert.deepEqual([first.prompt, second.prompt], ["left", "right"]);
  assert.deepEqual(left, { sent: { kind: "HostSilent", host: "resteered", steerId: first.steerId } });
  assert.deepEqual(right, { sent: { kind: "HostSilent", host: "resteered", steerId: second.steerId } });
  await host.send({ type: "TurnSteerDelivered", turnId, steerId: first.steerId });
  assert.partialDeepStrictEqual(await call("listSteers", { turnId }), {
    steers: [
      { prompt: "right", state: "Pending" },
      { prompt: "left", state: "Delivered" },
    ],
  });
});

test("a steer that its host answers while the snapshot is outstanding stays and counts as missed", async () => {
  const { connect, startNow, call } = await openSigned("snapping");
  const line = newLine();
  const host = await connect("snapping", [], line);
  const turn = await goTurn(host, (await startNow()).sessionId);
  const { turnId } = turn;
  const [arrived, thawed] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  line.beforeRead = () => {
    arrived.resolve();
    return thawed.promise;
  };
  const steering = call("steerTurn", { turnId, steer: { prompt: "too late" }, now: Date.now() });
  await arrived.promise;
  await completeTurn(turn, host);
  thawed.resolve();
  assert.partialDeepStrictEqual(await steering, { sent: { kind: "Sent", steer: { state: "Pending" } } });
  await storeSnapshot(host);
  assert.partialDeepStrictEqual(await call("listSteers", { turnId }), {
    steers: [{ prompt: "too late", state: "TurnEnded" }],
  });
  const ends = { events: ["TurnCompleted"], sessionId: null, triggerId: null, afterEventId: 0 };
  assert.partialDeepStrictEqual(await call("listEvents", ends), {
    listed: { page: { events: [{ missedSteers: 1 }] } },
  });
});

test("a wake that its host took too late runs in the warm box, though an older turn is first in line", async () => {
  const { tenant, connect, startNow, send, call } = await openSigned("overtaken");
  const line = newLine();
  const host = await connect("overtaken", [], line);
  const { sessionId } = await startNow();
  const first = await goTurn(host, sessionId);
  const { subscription } = await planFor(call, sessionId, { events: ["TurnCompleted"] });
  assert.ok(subscription);
  const crew = await goTurn(host, (await startNow()).sessionId);
  await send(sessionId, "lined");

  line.answers = false;
  await completeTurn(crew, host);
  await storeSnapshot(host);
  await tenant().wakeSubscription({ type: "WakeSubscription", subscriptionId: subscription.subscriptionId });
  line.answers = true;

  await completeTurn(first, host);
  await storeSnapshot(host);

  const starts = [];
  for (let at = 0; at < 4; at += 1) starts.push(await host.next("TurnStart"));
  assert.deepEqual(
    starts.map(({ sessionId: of, prompt }) => [of === sessionId, prompt.includes(crew.turnId) ? "wake" : prompt]),
    [
      [true, "prompt"],
      [false, "prompt"],
      [true, "lined"],
      [true, "wake"],
    ],
  );
  const woken = await goTurn(host, sessionId, first.boxId);
  assert.match(woken.prompt, new RegExp(crew.turnId));
  assert.equal(woken.boxId, first.boxId);
  assert.equal(woken.snapshots.length, 1);
  await completeTurn(woken, host);
  await storeSnapshot(host);
  assert.equal((await goTurn(host, sessionId, first.boxId)).prompt, "lined");
});
