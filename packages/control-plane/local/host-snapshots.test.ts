import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Channel } from "../../control-plane-test/test/channel.ts";
import { tenantApi } from "../src/tenant-api.ts";
import {
  answerSnapshot,
  complete,
  dial,
  ended,
  enrol,
  env,
  harness,
  pass,
  restart,
  rowsWritten,
  runTurn,
  stopSession,
} from "./clocked-host.ts";

after(() => harness.close());

const _rowsAt = async (hostId: string, step: () => Promise<unknown>): Promise<{ tenant: number; host: number }> => {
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

test("a running turn that two heartbeats of its host do not name ends HostDropped", async (t) => {
  const id = "unasked";
  const channel = await runFinished(id);
  t.after(channel.close);
  for (const _ of ["first", "second"]) await channel.beat({ sessionIds: [id], turnIds: [] });
  assert.deepEqual(await ended(id), { state: "Failed", reason: "HostDropped", stored: 0, failed: 0 });
});

test("a session stopped during a snapshot after a tenant restart stores the snapshot and then tears its box down", async (t) => {
  const channel = await runFinished("stopped");
  t.after(channel.close);
  await channel.send(complete("stopped"));
  const request = await channel.next("SnapshotRequest");
  await restart();
  await stopSession("stopped");
  await answerSnapshot(request, channel);
  assert.equal((await channel.next("BoxTeardown")).sessionId, "stopped");
  assert.deepEqual(await ended("stopped"), { state: "Failed", reason: "SnapshotNotStored", stored: 1, failed: 0 });
});

test("an eviction and a revoke during a snapshot end the turn SnapshotNotStored", async (t) => {
  const evicted = await runFinished("evicted");
  t.after(evicted.close);
  await evicted.send(complete("evicted"));
  const request = await evicted.next("SnapshotRequest");
  await evicted.beat({ sessionIds: ["evicted"], turnIds: [] }, 1);
  assert.deepEqual(await ended("evicted"), { state: "Failed", reason: "SnapshotNotStored", stored: 0, failed: 0 });
  await answerSnapshot(request, evicted);
  assert.equal((await ended("evicted")).stored, 1);

  const revoked = await runFinished("revoked");
  await revoked.send(complete("revoked"));
  await revoked.next("SnapshotRequest");
  await tenantApi(env.TENANT, "tenant").call("revokeHost", {
    tenantId: "tenant",
    hostId: "revoked",
    hostName: "revoked",
    drainUntil: await pass(0),
    alreadyRevoked: false,
  });
  assert.deepEqual(await ended("revoked"), { state: "Failed", reason: "SnapshotNotStored", stored: 0, failed: 1 });
});
