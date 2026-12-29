import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { type Channel, DialSocket, type HostMessage, newLine } from "../../control-plane-test/test/channel.ts";
import { completeTurn, goTurn } from "../../control-plane-test/test/turns.ts";
import { RELEASE_CACHE_MS } from "../src/releases.ts";
import {
  apiOrigin,
  env,
  harness,
  openTenant,
  personRequests,
  personToken,
  planFor,
  publish,
  RESULT,
  REVOKED_HOSTS,
  requestsWith,
  supervisorApi,
} from "./hosted-tenant.ts";
import { localRelease } from "./release.ts";

after(() => harness.close());

const SIGNED = { origin: supervisorApi, signed: true };
const PERSON = { kind: "Person", principalId: "principal" };
const MINUTE_MS = 60_000;

const openSigned = async (id: string, hostIds = [id]) => {
  const opened = await openTenant(id, hostIds);
  const { call, connect, sessionOf } = opened;
  return {
    ...opened,
    dial: (hostId = id) => connect(hostId, [], 0, SIGNED),
    startNow: () => opened.start({}, Date.now()),
    send: (sessionId: string, prompt: string) =>
      call("sendTurn", { sessionId, send: { prompt }, caller: PERSON, hosts: [], now: Date.now() }),
    stateOf: async (sessionId: string) => (await sessionOf(sessionId)).state,
  };
};

const storeSnapshot = async (host: Channel): Promise<void> => {
  const { snapshotId, storageKey } = await host.next("SnapshotRequest");
  await env.STORE.put(storageKey, "snapshot");
  await host.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
};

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

type Appended = { event: string; after: number; page: { lines: { text: string }[] } };

const follow = async (token: string, sessionId: string) => {
  const url = new URL("/v1/events?transcripts=true", apiOrigin.replace(/^http/, "ws"));
  const socket = new DialSocket(url, { headers: { authorization: `Bearer ${token}` } });
  const [following, stopped] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const appended: Appended[] = [];
  socket.addEventListener("message", ({ data }) => {
    const event = JSON.parse(String(data)) as Appended;
    if (event.event === "TranscriptFollowing") following.resolve();
    if (event.event === "TranscriptAppended") appended.push(event);
    if (event.event === "SessionIdle") stopped.resolve();
  });
  await new Promise((resolve) => socket.addEventListener("open", resolve));
  socket.send(JSON.stringify({ type: "TranscriptFollow", sessions: [{ sessionId, compact: false }] }));
  await following.promise;
  return { appended, stopped: stopped.promise, close: () => socket.close() };
};

const storedOf = async (turnId: string): Promise<unknown[]> => {
  const { results } = await env.DB.prepare(`SELECT * FROM turn_transcripts WHERE turn_id = '${turnId}'`).run();
  const { objects } = await env.STORE.list({ prefix: "" });
  return [results, objects.map(({ key }) => key).filter((key) => key.includes(`/lines/${turnId}/`))];
};

test("lines reach a follower and the store past the tenant's object, and a batch sent again changes nothing", async (t) => {
  const id = "passes";
  const { tenant, dial, startNow, turnOf, call } = await openSigned(id);
  const host = await dial();
  const { sessionId } = await startNow();
  const { turnId } = await goTurn(host, sessionId);
  const token = await personToken(id);
  const followed = await follow(token, sessionId);
  t.after(followed.close);
  await Promise.all([tenant().takeHeard(), tenant().takeListed()]);
  const printed = [...Array.from({ length: 599 }, (_, at) => JSON.stringify({ line: at + 1 })), RESULT];
  for (const at of [0, 200, 400])
    await host.send({ type: "TurnLines", turnId, firstLineSeq: at + 1, lines: printed.slice(at, at + 200) });
  assert.deepEqual(await tenant().takeHeard(), []);
  await host.send({ type: "TurnComplete", turnId, lastLineSeq: 600, completedAt: new Date().toISOString() });
  await storeSnapshot(host);
  await followed.stopped;
  assert.deepEqual(
    followed.appended.map(({ after }) => after),
    [0, 200, 400],
  );
  assert.deepEqual(
    followed.appended.flatMap(({ page }) => page.lines.map(({ text }) => text)),
    printed,
  );

  const { state, lineCount } = await turnOf(turnId);
  assert.deepEqual([state, lineCount], ["Completed", 600]);
  const read = await requestsWith(token)(
    `/v1/sessions/${sessionId}/transcript?after=250&limit=1000&maxBytes=1048576`,
    {},
  );
  const { lines } = (await read.json()) as Appended["page"];
  assert.deepEqual(
    lines.map(({ text }) => text),
    printed.slice(250),
  );
  const [, files] = (await storedOf(turnId)) as [unknown, string[]];
  assert.deepEqual(
    files,
    [1, 2, 3].map((file) => `${id}/lines/${turnId}/${file}.jsonl`),
  );
  await call("deleteSession", { sessionId });
  assert.deepEqual([await storedOf(turnId), await tenant().takeListed()], [[[], []], []]);
});

test("lines that the table of transcripts does not take come back as a 500, and are there once when sent again", async () => {
  const { dial, startNow, turnOf } = await openSigned("overloads");
  const host = await dial();
  const { turnId } = await goTurn(host, (await startNow()).sessionId);
  await env.DB.prepare(
    `CREATE TRIGGER refuses_lines BEFORE UPDATE ON turn_transcripts WHEN OLD.turn_id = '${turnId}' BEGIN SELECT RAISE(ABORT, 'not now'); END`,
  ).run();
  const batch = { type: "TurnLines" as const, turnId, firstLineSeq: 1, lines: ["{}", RESULT] };
  await assert.rejects(host.send(batch), /messages got 500/);
  await env.DB.prepare("DROP TRIGGER refuses_lines").run();
  await host.send(batch);
  await host.send({ type: "TurnComplete", turnId, lastLineSeq: 2, completedAt: new Date().toISOString() });
  await storeSnapshot(host);
  const { state, lineCount } = await turnOf(turnId);
  assert.deepEqual([state, lineCount], ["Completed", 2]);
});

test("batches of different sizes that arrive at once leave every line in its place", async () => {
  const { dial, startNow, turnOf } = await openSigned("overlaps");
  const host = await dial();
  const { sessionId } = await startNow();
  const { turnId } = await goTurn(host, sessionId);
  const printed = [...Array.from({ length: 9 }, (_, at) => JSON.stringify({ line: at + 1 })), RESULT];
  const sendFirst = (count: number) =>
    host.send({ type: "TurnLines", turnId, firstLineSeq: 1, lines: printed.slice(0, count) });
  await Promise.allSettled([3, 9, 5, 7, 1, 8].map(sendFirst));
  await sendFirst(10);
  await host.send({ type: "TurnComplete", turnId, lastLineSeq: 10, completedAt: new Date().toISOString() });
  await storeSnapshot(host);
  assert.equal((await turnOf(turnId)).state, "Completed");
  const request = requestsWith(await personToken("overlaps"));
  const read = await request(`/v1/sessions/${sessionId}/transcript?after=0&limit=1000&maxBytes=1048576`, {});
  const { lines } = (await read.json()) as Appended["page"];
  assert.deepEqual(
    lines.map(({ text }) => text),
    printed,
  );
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

test("lines of a turn that is not the host's, that has ended or that miss a batch are refused and stored nowhere", async (t) => {
  const { dial, startNow, turnOf } = await openSigned("refuses", ["refuses"]);
  const host = await dial();
  const stranger = await (await openSigned("stranger")).dial();
  const { sessionId } = await startNow();
  const { turnId } = await goTurn(host, sessionId);
  const followed = await follow(await personToken("refuses"), sessionId);
  t.after(followed.close);
  await host.send({ type: "TurnLines", turnId, firstLineSeq: 1, lines: ["{}"] });
  const before = await storedOf(turnId);
  const next = { type: "TurnLines" as const, turnId, firstLineSeq: 2, lines: [RESULT] };
  await assert.rejects(stranger.send(next), /messages got 422.*which is not offered to it/);
  await assert.rejects(
    stranger.send({ ...next, turnId: "nothing" }),
    /messages got 422.*turn nothing, which is not offered to it/,
  );
  await assert.rejects(host.send({ ...next, firstLineSeq: 3 }), /messages got 422.*do not follow on line 1/);
  assert.deepEqual(await storedOf(turnId), before);

  await host.send({ type: "TurnComplete", turnId, lastLineSeq: 3, completedAt: new Date().toISOString() });
  const { state, reason, lineCount } = await turnOf(turnId);
  assert.deepEqual([state, reason, lineCount], ["Failed", "TranscriptGap", 1]);
  await assert.rejects(host.send(next), /messages got 422.*which is not offered to it/);
  const [, files] = await storedOf(turnId);
  assert.deepEqual([files, followed.appended.length], [before[1], 1]);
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

  const { host, sessionId, offer, stateOf, turnOf } = await revoked(finishes);
  await completeTurn(offer, host);
  await storeSnapshot(host);
  await host.beat({ sessionIds: [sessionId], turnIds: [] });
  const { boxId } = await host.next("BoxTeardown");
  await assert.rejects(host.send({ type: "BoxGone", sessionId, boxId }), /messages got 403.*HostRevoked/);
  assert.deepEqual([(await turnOf(offer.turnId)).state, await stateOf(sessionId)], ["Completed", "Stopped"]);
  await assert.rejects(host.beat(none), /heartbeat got 403.*HostRevoked/);

  const lost = await revoked(loses);
  await lost.store("DELETE FROM host_drains");
  await assert.rejects(lost.host.beat(none), /heartbeat got 403.*HostRevoked/);
});

test("a revoke and a delete that the central database refuses leave the host at work", async () => {
  const [, , id = ""] = REVOKED_HOSTS;
  const { dial, startNow, turnOf, store } = await openSigned(id);
  const host = await dial();
  const first = await goTurn(host, (await startNow()).sessionId);
  await env.DB.prepare(
    `CREATE TRIGGER refuses BEFORE UPDATE OF state ON hosts WHEN NEW.host_id = '${id}' BEGIN SELECT RAISE(ABORT, 'refused'); END`,
  ).run();
  const request = await personRequests(id);
  assert.equal((await request(`/v1/hosts/${id}/revoke`, { method: "POST" })).status, 500);
  assert.equal((await request(`/v1/hosts/${id}`, { method: "DELETE" })).status, 500);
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

test("a host that goes back to its channel and signs again gets each start where it is", async () => {
  const { dial, connect, startNow } = await openSigned("switches");
  for (const open of [dial, () => connect("switches", []), dial]) {
    const host = await open();
    const { sessionId } = await startNow();
    assert.equal((await goTurn(host, sessionId)).sessionId, sessionId);
  }
});

test("steers that a host misses without its orders socket go out again oldest first, with the same ids, when it opens", async () => {
  const { dial, startNow, call } = await openSigned("resteered");
  const host = await dial();
  const { turnId } = await goTurn(host, (await startNow()).sessionId);
  host.close();
  await host.closed;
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
  const host = await connect("snapping", [], 0, { ...SIGNED, line });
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

test("a wake that its host took too late runs in the warm box after a new image, though an older turn is first in line", async (t) => {
  const { tenant, connect, startNow, send, call } = await openSigned("overtaken");
  const line = newLine();
  const host = await connect("overtaken", [], 0, { ...SIGNED, line });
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

  t.after(() => publish(localRelease()));
  const [base] = localRelease().bases;
  assert.ok(base);
  await publish({ ...localRelease(), bases: [{ ...base, imageDigest: "f".repeat(64) }] });
  await tenant().pass(RELEASE_CACHE_MS);
  await host.beat({ sessionIds: [sessionId, crew.sessionId], turnIds: [first.turnId] });
  await completeTurn(first, host);
  await storeSnapshot(host);

  const woken = await goTurn(host, sessionId, first.boxId);
  assert.match(woken.prompt, new RegExp(crew.turnId));
  assert.equal(woken.boxId, first.boxId);
  assert.notDeepEqual(woken.image, first.image);
  assert.equal(woken.snapshots.length, 1);
  await completeTurn(woken, host);
  await storeSnapshot(host);
  assert.equal((await goTurn(host, sessionId, first.boxId)).prompt, "lined");
});
