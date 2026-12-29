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
