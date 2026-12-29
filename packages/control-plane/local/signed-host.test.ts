import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Channel, HostMessage } from "../../control-plane-test/test/channel.ts";
import { completeTurn, goTurn } from "../../control-plane-test/test/turns.ts";
import { env, harness, openTenant, RESULT, supervisorApi } from "./hosted-tenant.ts";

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

test("a message about what is on another host is refused and changes nothing", async () => {
  const { dial, startNow, store } = await openSigned("mine", ["mine", "other"]);
  const [mine, other] = [await dial("mine"), await dial("other")];
  const { sessionId } = await startNow();
  const [{ host_id }] = (await store("SELECT host_id FROM line_turns")) as [{ host_id: string }];
  const [host, stranger] = host_id === "mine" ? [mine, other] : [other, mine];
  const { turnId, boxId, prompt } = await goTurn(host, sessionId);
  const everything = () => store("SELECT * FROM turn_records JOIN session_records USING (session_id)");
  const before = await everything();
  const now = new Date().toISOString();
  const messages: HostMessage[] = [
    { type: "TurnLines", turnId, firstLineSeq: 1, lines: [RESULT] },
    { type: "TurnComplete", turnId, lastLineSeq: 0, completedAt: now },
    { type: "TurnFailed", turnId, reason: "HarnessExited", detail: "ended", failedAt: now },
    { type: "TurnReady", sessionId, waiting: [{ turnId, prompt }] },
    { type: "RestoreChunks", turnId, part: 0, chunks: [] },
    { type: "BoxGone", sessionId, boxId },
  ];
  for (const message of messages)
    await assert.rejects(stranger.send(message), /messages got 422.*InvalidRequest/, message.type);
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

test("a revoked host still signs in until its last turn has ended", async () => {
  const { dial, startNow, call, stateOf } = await openSigned("revoked");
  const host = await dial();
  const { sessionId } = await startNow();
  const offer = await goTurn(host, sessionId);
  const drainUntil = Date.now() + MINUTE_MS;
  await env.DB.prepare(`UPDATE hosts SET state = 'Revoked', drain_until = ${drainUntil}`).run();
  await call("revokeHost", { hostId: "revoked", hostName: "revoked", drainUntil, alreadyRevoked: false });
  await completeTurn(offer, host);
  await storeSnapshot(host);
  await host.beat({ sessionIds: [sessionId], turnIds: [] });
  await host.send({ type: "BoxGone", sessionId, boxId: (await host.next("BoxTeardown")).boxId });
  assert.equal(await stateOf(sessionId), "Stopped");
  await assert.rejects(host.beat({ sessionIds: [], turnIds: [] }), /heartbeat got 403.*HostRevoked/);
});

test("a host that goes back to its channel and signs again gets each start where it is", async () => {
  const { dial, connect, startNow } = await openSigned("switches");
  for (const open of [dial, () => connect("switches", []), dial]) {
    const host = await open();
    const { sessionId } = await startNow();
    assert.equal((await goTurn(host, sessionId)).sessionId, sessionId);
  }
});
