import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Channel } from "../../control-plane-test/test/channel.ts";
import { turnSnapshotIdOf } from "../src/id.ts";
import { tenantApi } from "../src/tenant-api.ts";
import type { SnapshotRequest } from "../src/tenant-records.ts";
import {
  answerSnapshot,
  askSnapshot,
  complete,
  dial,
  ended,
  enrol,
  env,
  failedAt,
  harness,
  IDLE,
  pass,
  resent,
  restart,
  rowsIn,
  rowsWritten,
  runTurn,
  SNAPSHOT_DEADLINE_MS,
  stopSession,
  store,
  TURN_DETAILS,
  turnRow,
} from "./clocked-host.ts";

after(() => harness.close());

const rowsAt = async (hostId: string, step: () => Promise<unknown>): Promise<{ tenant: number; host: number }> => {
  let host = 0;
  const tenant = await rowsWritten(
    "tenant",
    async () => {
      host = await rowsWritten(hostId, step);
    },
    "TENANT",
  );
  return { tenant, host };
};

const runFinished = async (id: string): Promise<Channel> => {
  await enrol(id);
  await runTurn(id, id, { result: "Success" });
  const channel = await dial(id);
  await channel.beat({ sessionIds: [id], turnIds: [id] });
  return channel;
};

test("a host that reconnects during a snapshot it acknowledged gets the same order after the host object restarts", async (t) => {
  await enrol("again");
  await runTurn("again", "again", { result: "Success" });
  const first = await dial("again");
  const request = await askSnapshot("again", first);
  await first.beat({ sessionIds: ["again"], turnIds: ["again"] });
  await restart("HOST", "again");
  assert.deepEqual(await env.HOST.getByName("again").askedSnapshots(), [request]);

  await pass("again", 60_000);
  const second = await dial("again", first.received());
  t.after(second.close);
  const { snapshotId, storageKey, uploadExpiresAt } = await second.next("SnapshotRequest");
  assert.deepEqual(
    { snapshotId, storageKey, uploadExpiresAt },
    {
      snapshotId: request.snapshotId,
      storageKey: request.storageKey,
      uploadExpiresAt: new Date(request.createdAt + SNAPSHOT_DEADLINE_MS).toISOString(),
    },
  );
  await answerSnapshot(request, second);
  assert.deepEqual(await ended("again"), { state: "Completed", reason: undefined, stored: 1, failed: 0 });
});

test("a finished turn writes one host row for its snapshot order and no tenant row until the snapshot is stored", async (t) => {
  const channel = await runFinished("ordered");
  t.after(channel.close);
  assert.deepEqual(await rowsAt("ordered", () => channel.send(complete("ordered"))), { tenant: 0, host: 1 });
  const order = await channel.next("SnapshotRequest");
  assert.deepEqual(await rowsAt("ordered", () => answerSnapshot(order, channel)), { tenant: 3, host: 0 });
  assert.deepEqual(await ended("ordered"), { state: "Completed", reason: undefined, stored: 1, failed: 0 });
});

test("a repeated TurnComplete changes nothing about the snapshot order that is out", async (t) => {
  const channel = await runFinished("repeated");
  t.after(channel.close);
  const host = env.HOST.getByName("repeated");
  await channel.send(complete("repeated"));
  const order = await channel.next("SnapshotRequest");
  const asked = await host.askedSnapshots();
  const received = channel.received();
  await pass("repeated", 60_000);
  await channel.beat({ sessionIds: ["repeated"], turnIds: ["repeated"] });
  assert.deepEqual(await rowsAt("repeated", () => channel.send(complete("repeated"))), { tenant: 0, host: 0 });
  assert.equal(channel.received(), received);
  assert.deepEqual(await host.askedSnapshots(), asked);
  await answerSnapshot(order, channel);
  assert.deepEqual(await ended("repeated"), { state: "Completed", reason: undefined, stored: 1, failed: 0 });
});

test("a snapshot order that the host object refused stays on the turn, and goes out when the host connects again", async (t) => {
  const first = await runFinished("unsent");
  await env.HOST.getByName("unsent").refuseAsk();
  void first.send(complete("unsent"));
  await first.closed;
  const [held] = JSON.parse(String((await turnRow("unsent")).details)).snapshotRequests;
  assert.equal(held.snapshotId, turnSnapshotIdOf("unsent"));

  const second = await resent("unsent", first);
  t.after(second.close);
  const order = await second.next("SnapshotRequest");
  assert.equal(order.snapshotId, held.snapshotId);
  await answerSnapshot(order, second);
  assert.deepEqual(await ended("unsent"), { state: "Completed", reason: undefined, stored: 1, failed: 0 });
});

test("a TurnComplete that the host object never acknowledged before its restart gives the same order with the first deadline", async (t) => {
  const first = await runFinished("unacknowledged");
  const host = env.HOST.getByName("unacknowledged");
  await host.holdAsk();
  void first.send(complete("unacknowledged"));
  await host.askStarted();
  const order = await first.next("SnapshotRequest");
  await restart("HOST", "unacknowledged");

  await pass("unacknowledged", 60_000);
  const second = await dial("unacknowledged", first.received());
  t.after(second.close);
  await Promise.all(first.unacked().map(second.send));
  const { snapshotId, storageKey, uploadExpiresAt } = await second.next("SnapshotRequest");
  assert.deepEqual(
    { snapshotId, storageKey, uploadExpiresAt },
    { snapshotId: order.snapshotId, storageKey: order.storageKey, uploadExpiresAt: order.uploadExpiresAt },
  );
  await answerSnapshot(order, second);
  assert.deepEqual(await ended("unacknowledged"), { state: "Completed", reason: undefined, stored: 1, failed: 0 });
});

test("a turn that completes while a person stops its session gives the host one snapshot id, and the snapshot is stored", async (t) => {
  const channel = await runFinished("crossed-end");
  t.after(channel.close);
  const host = env.HOST.getByName("crossed-end");
  await host.holdAsk();
  const stopped = stopSession("crossed-end");
  await host.askStarted();
  await channel.send(complete("crossed-end"));
  const order = await channel.next("SnapshotRequest");
  await channel.beat({ sessionIds: ["crossed-end"], turnIds: ["crossed-end"] });
  await host.finishAsk();
  await stopped;
  assert.equal((await channel.next("SnapshotRequest")).snapshotId, order.snapshotId);
  await answerSnapshot(order, channel);
  assert.equal((await channel.next("BoxTeardown")).sessionId, "crossed-end");
  assert.deepEqual(await ended("crossed-end"), { state: "Failed", reason: "Cancelled", stored: 1, failed: 0 });
});

test("a completed turn that its host then reports failed ends SnapshotNotStored when the host object restarts in between", async (t) => {
  const first = await runFinished("crashed");
  await first.send(complete("crashed"));
  const order = await first.next("SnapshotRequest");
  const host = env.HOST.getByName("crashed");
  await host.holdAsk();
  void first.send({ type: "TurnFailed", turnId: "crashed", reason: "HarnessExited", detail: "crashed", failedAt });
  await host.askStarted();
  await restart("HOST", "crashed");

  const second = await dial("crashed", first.received());
  t.after(second.close);
  await Promise.all(first.unacked().map(second.send));
  assert.deepEqual(await ended("crashed"), { state: "Failed", reason: "SnapshotNotStored", stored: 0, failed: 0 });
  await answerSnapshot(order, second);
  assert.equal((await ended("crashed")).stored, 1);
});

test("a completed turn that its host then reports failed keeps its snapshot when the host object cannot be asked", async (t) => {
  const first = await runFinished("unread");
  await first.send(complete("unread"));
  const order = await first.next("SnapshotRequest");
  await env.HOST.getByName("unread").refuseAsk();
  void first.send({ type: "TurnFailed", turnId: "unread", reason: "HarnessExited", detail: "crashed", failedAt });
  const second = await resent("unread", first);
  t.after(second.close);
  assert.deepEqual(await ended("unread"), { state: "Failed", reason: "SnapshotNotStored", stored: 0, failed: 0 });
  await answerSnapshot(order, second);
  assert.equal((await ended("unread")).stored, 1);
});

test("a stored snapshot completes its turn when the host object cannot be asked at first", async (t) => {
  const first = await runFinished("unmatched");
  await first.send(complete("unmatched"));
  const order = await first.next("SnapshotRequest");
  await env.HOST.getByName("unmatched").refuseAsk();
  void answerSnapshot(order, first);
  const second = await resent("unmatched", first);
  t.after(second.close);
  assert.deepEqual(await ended("unmatched"), { state: "Completed", reason: undefined, stored: 1, failed: 0 });
});

test("a repeated TurnFailed of an ended turn leaves the order of the running turn with the host object", async (t) => {
  const channel = await runFinished("current");
  t.after(channel.close);
  await store(
    `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
     VALUES ('earlier', 'current', 0, 'Failed', 'Ended', 1, 'current', 'box', 0, 0, 'prompt', '${TURN_DETAILS}')`,
  );
  await channel.send(complete("current"));
  const order = await channel.next("SnapshotRequest");
  const failed = {
    type: "TurnFailed",
    turnId: "earlier",
    reason: "HarnessExited",
    detail: "crashed",
    failedAt,
  } as const;
  assert.deepEqual(await rowsAt("current", () => channel.send(failed)), { tenant: 0, host: 0 });
  await answerSnapshot(order, channel);
  assert.deepEqual(await ended("current"), { state: "Completed", reason: undefined, stored: 1, failed: 0 });
});

test("a turn that completes with a warning still shows it", async (t) => {
  const channel = await runFinished("warned");
  t.after(channel.close);
  await channel.send({ ...complete("warned"), warning: "the connector is not connected" });
  await answerSnapshot(await channel.next("SnapshotRequest"), channel);
  const { turn } = await tenantApi(env.TENANT, "tenant").call("getTurn", { tenantId: "tenant", turnId: "warned" });
  assert.deepEqual(
    [turn?.state, turn?.state === "Completed" ? turn.warning : undefined],
    ["Completed", "the connector is not connected"],
  );
});

for (const [ending, end] of Object.entries<(channel: Channel, request: SnapshotRequest) => Promise<void>>({
  "a heartbeat without its box": (channel) => channel.beat(IDLE),
  "a BoxGone": (channel, { sessionId, boxId }) => channel.send({ type: "BoxGone", sessionId, boxId }),
  "a SnapshotFailed": (channel, { snapshotId }) =>
    channel.send({ type: "SnapshotFailed", snapshotId, reason: "SnapshotUnwritable", detail: "failed", failedAt }),
})) {
  test(`a turn ends SnapshotNotStored when ${ending} follows a snapshot order that only the host object holds`, async (t) => {
    const id = ending.replaceAll(" ", "-");
    await enrol(id);
    await runTurn(id, id);
    const channel = await dial(id);
    t.after(channel.close);
    await end(channel, await askSnapshot(id, channel));
    assert.deepEqual(await ended(id), { state: "Failed", reason: "SnapshotNotStored", stored: 0, failed: 1 });
  });
}

test("a running turn that its host does not name ends HostDropped when no order is out, or when its snapshot already failed", async (t) => {
  for (const id of ["unasked", "answered"]) {
    await enrol(id);
    await runTurn(id, id);
    const channel = await dial(id);
    t.after(channel.close);
    await channel.beat({ sessionIds: [id], turnIds: [id] });
    if (id === "answered") {
      const { sessionId, createdAt, ...asked } = await askSnapshot(id, channel);
      const failure = { ...asked, reason: "SnapshotUnwritable", detail: "failed", failedAt, createdAt };
      await store(
        `UPDATE session_records SET details = json_set(details, '$.snapshotFailures', json('${JSON.stringify([failure])}'))
         WHERE session_id = '${sessionId}'`,
      );
      await restart("TENANT", "tenant");
    }
    await channel.beat({ sessionIds: [id], turnIds: [] });
    assert.deepEqual(await ended(id), {
      state: "Failed",
      reason: "HostDropped",
      stored: 0,
      failed: id === "answered" ? 1 : 0,
    });
  }
});

test("a session stopped during a snapshot after a tenant restart stores the snapshot and then tears its box down", async (t) => {
  await enrol("stopped");
  await runTurn("stopped", "stopped");
  const channel = await dial("stopped");
  t.after(channel.close);
  const request = await askSnapshot("stopped", channel);
  await restart("TENANT", "tenant");
  await stopSession("stopped");
  const { sessionId: _session, turnId: _turn, ...held } = request;
  assert.deepEqual(JSON.parse(String((await turnRow("stopped")).details)).snapshotRequests, [held]);

  await answerSnapshot(request, channel);
  assert.equal((await channel.next("BoxTeardown")).sessionId, "stopped");
  assert.deepEqual(await ended("stopped"), { state: "Failed", reason: "SnapshotNotStored", stored: 1, failed: 0 });
});

test("an eviction and a stop that could not ask the host object change nothing, and the next stop tears the box down", async (t) => {
  await enrol("refused");
  await runTurn("refused", "refused");
  await store(
    `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
     VALUES ('queued', 'refused', 1, 'Offered', 'Waiting', 1, 'refused', 'box', 2, 2, 'prompt',
       json_set('${TURN_DETAILS}', '$.previousTurnId', 'refused'))`,
  );
  await store(
    `UPDATE session_records SET last_turn_id = 'queued',
       details = json_set(details, '$.newestTurnId', 'queued', '$.openTurnIds', json_array('refused', 'queued'))
     WHERE session_id = 'refused'`,
  );
  const states = async (): Promise<unknown[]> => [(await turnRow("refused")).state, (await turnRow("queued")).state];
  const channel = await dial("refused");
  t.after(channel.close);
  const request = await askSnapshot("refused", channel);
  const host = env.HOST.getByName("refused");
  await host.refuseAsk();
  channel.beat({ sessionIds: ["refused"], turnIds: ["refused"] }, 1);
  await host.askStarted();
  await host.refuseAsk();
  await assert.rejects(stopSession("refused"));
  assert.deepEqual(await states(), ["Running", "Offered"]);

  await stopSession("refused");
  assert.deepEqual(await states(), ["Failed", "Failed"]);
  await answerSnapshot(request, channel);
  assert.equal((await channel.next("BoxTeardown")).sessionId, "refused");
});

for (const [ending, end] of Object.entries<(id: string, channel: Channel) => unknown>({
  stop: (id) => assert.rejects(stopSession(id)),
  eviction: (id, channel) => void channel.beat({ sessionIds: [id], turnIds: [id] }, 1),
})) {
  test(`a stop sends the cancel that an earlier ${ending} could not send, and the session reaches Stopped`, {
    timeout: 10_000,
  }, async (t) => {
    const id = `uncancelled-${ending}`;
    await enrol(id);
    await runTurn(id, id);
    const channel = await dial(id);
    t.after(channel.close);
    const host = env.HOST.getByName(id);
    await host.refuseCancel();
    await end(id, channel);
    await host.cancelRefused();

    await stopSession(id);
    assert.equal((await channel.next("TurnCancel")).turnId, id);
    await channel.send({ type: "TurnFailed", turnId: id, reason: "Cancelled", detail: "cancelled", failedAt });
    await answerSnapshot(await channel.next("SnapshotRequest"), channel);
    assert.equal((await channel.next("BoxTeardown")).sessionId, id);
    await channel.send({ type: "BoxGone", sessionId: id, boxId: "box" });
    const { state } = await rowsIn("TENANT", "tenant", `SELECT state FROM session_records WHERE session_id = '${id}'`);
    assert.equal(state, "Stopped");
  });
}

test("a snapshot that arrives while a stop takes over its order is stored", async (t) => {
  await enrol("crossed-stop");
  await runTurn("crossed-stop", "crossed-stop");
  const channel = await dial("crossed-stop");
  t.after(channel.close);
  const request = await askSnapshot("crossed-stop", channel);
  const host = env.HOST.getByName("crossed-stop");
  await host.holdAsk();
  const answered = answerSnapshot(request, channel);
  await host.askStarted();
  await stopSession("crossed-stop");
  await host.finishAsk();
  await answered;
  assert.equal((await channel.next("BoxTeardown")).sessionId, "crossed-stop");
  assert.deepEqual(await ended("crossed-stop"), { state: "Failed", reason: "SnapshotNotStored", stored: 1, failed: 0 });
});

test("an eviction and a revoke during a snapshot end the turn SnapshotNotStored", async (t) => {
  await enrol("evicted");
  await runTurn("evicted", "evicted");
  const evicted = await dial("evicted");
  t.after(evicted.close);
  const request = await askSnapshot("evicted", evicted);
  await evicted.beat({ sessionIds: ["evicted"], turnIds: [] }, 1);
  assert.deepEqual(await ended("evicted"), { state: "Failed", reason: "SnapshotNotStored", stored: 0, failed: 0 });
  await answerSnapshot(request, evicted);
  assert.equal((await ended("evicted")).stored, 1);

  await enrol("revoked");
  await runTurn("revoked", "revoked");
  await askSnapshot("revoked", await dial("revoked"));
  await tenantApi(env.TENANT, "tenant").call("revokeHost", {
    tenantId: "tenant",
    hostId: "revoked",
    hostName: "revoked",
    drainUntil: await pass("revoked", 0),
    alreadyRevoked: false,
  });
  assert.deepEqual(await ended("revoked"), { state: "Failed", reason: "SnapshotNotStored", stored: 0, failed: 1 });
});

test("the host object forgets a snapshot order at the next order for its box, and at a Welcome once its turn is over", async (t) => {
  await enrol("forgets");
  await runTurn("forgets", "forgets");
  const host = env.HOST.getByName("forgets");
  const first = await dial("forgets");
  const request = await askSnapshot("forgets", first);
  await host.send({ type: "BoxDiscard", sessionId: "forgets", boxId: "stale" });
  assert.deepEqual(await host.askedSnapshots(), [request]);
  await host.send({ type: "BoxTeardown", sessionId: "forgets", boxId: "box" });
  assert.deepEqual(await host.askedSnapshots(), []);

  await first.next("BoxTeardown");
  await first.beat({ sessionIds: ["forgets"], turnIds: ["forgets"] });
  await askSnapshot("forgets", first);
  await answerSnapshot(request, first);
  assert.deepEqual(await host.askedSnapshots(), [request]);
  first.close();
  const second = await dial("forgets", first.received());
  t.after(second.close);
  assert.deepEqual(await host.askedSnapshots(), []);
});
