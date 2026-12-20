import assert from "node:assert/strict";
import { test } from "node:test";
import { CloseCode, ProblemSchema } from "@tumpel/schemas";
import { CHANNEL_PROTOCOL_NEWEST } from "../../src/channel/protocol.ts";
import { World } from "./harness/world.ts";

const HOST_DRAIN_MS = 4 * 60 * 60 * 1000;
const DRAIN_HEARTBEAT_MS = 60_000;

test("revoking a host tears down its idle box and lets its running turn finish and snapshot before the channel closes, moving both sessions off the host", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "box", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  const idle = await world.startSession({ prompt: "leave a warm box", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  const running = await world.startSession({ prompt: "run while the host is revoked", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);

  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200, await revoked.clone().text());
  assert.equal((await world.session(idle.sessionId)).state, "Stopping");
  assert.equal(host.take("BoxTeardown").type, "BoxTeardown");
  await host.dropsIdleBox(first);
  assert.equal((await world.session(idle.sessionId)).state, "Stopped");
  assert.equal((await world.session(running.sessionId)).state, "Running");
  const again = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
  assert.equal(again.status, 200, await again.clone().text());
  assert.equal((await world.session(running.sessionId)).state, "Running");
  host.assertOpen("while its running turn drains");

  await host.finishes(offer);
  assert.equal(host.take("BoxTeardown").type, "BoxTeardown");
  host.assertOpen("while the finished session's box tears down");
  await host.dropsIdleBox(offer);
  await world.alarmStep();
  assert.equal((await host.closed()).code, CloseCode.Revoked);
  assert.equal((await world.turn(offer.turnId)).state, "Completed");
  assert.equal((await world.session(running.sessionId)).state, "Stopped");
});

test("a turn still running when the drain limit passes fails HostRevoked, and its session reads Failed and refuses a send naming the host", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "box", {
    protocolVersion: CHANNEL_PROTOCOL_NEWEST,
    heartbeatMs: DRAIN_HEARTBEAT_MS,
  });
  const session = await world.startSession({ prompt: "run past the drain limit", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);

  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200, await revoked.clone().text());
  await world.tick(HOST_DRAIN_MS);
  await world.alarmStep();

  assert.equal((await host.closed()).code, CloseCode.Revoked);
  const failed = await world.turn(offer.turnId);
  assert.equal(failed.state === "Failed" && failed.reason, "HostRevoked");
  assert.match(failed.state === "Failed" ? failed.detail : "", /host box was revoked before this turn finished/);
  assert.equal((await world.session(session.sessionId)).state, "Failed");
  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "go on" }),
  );
  assert.equal(sent.status, 409);
  const problem = ProblemSchema.parse(await sent.json());
  assert.equal(problem.code, "SessionFailed");
  assert.match(
    problem.detail,
    /failed HostRevoked and takes no more turns: host box was revoked before this turn finished/,
  );
});

test("revoking a host again fails the idle sessions an earlier revoke left stranded on it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "box", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  const session = await world.startSession({ prompt: "leave a warm box", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.finishes(offer);
  world.db.sql.exec("UPDATE hosts SET state = 'Revoked' WHERE host_id = ?", host.hostId);
  assert.equal((await world.session(session.sessionId)).state, "Idle");

  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200, await revoked.clone().text());

  assert.equal((await host.closed()).code, CloseCode.Revoked);
  assert.equal((await world.session(session.sessionId)).state, "Failed");
  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "go on" }),
  );
  assert.equal(sent.status, 409);
  const problem = ProblemSchema.parse(await sent.json());
  assert.equal(problem.code, "SessionFailed");
  assert.match(
    problem.detail,
    /failed HostRevoked and takes no more turns: host box was revoked before the session moved off it/,
  );
});

test("an idle session whose last snapshot failed asks its box for a snapshot on revoke, and fails HostRevoked when the host goes before storing it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "box", {
    protocolVersion: CHANNEL_PROTOCOL_NEWEST,
    heartbeatMs: DRAIN_HEARTBEAT_MS,
  });
  const session = await world.startSession({ prompt: "leave work only on the box", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  const rejected = host.take("SnapshotRequest");
  assert.ok("snapshotId" in rejected);
  await host.says({
    type: "SnapshotFailed",
    snapshotId: rejected.snapshotId,
    reason: "UploadRejected",
    detail: "the store refused the upload",
    failedAt: new Date(Date.now()).toISOString(),
  });
  const unstored = await world.turn(offer.turnId);
  assert.equal(unstored.state === "Failed" && unstored.reason, "SnapshotNotStored");
  const retried = host.take("SnapshotRequest");
  assert.ok("snapshotId" in retried);
  await host.says({
    type: "SnapshotFailed",
    snapshotId: retried.snapshotId,
    reason: "UploadRejected",
    detail: "the store refused the upload again",
    failedAt: new Date(Date.now()).toISOString(),
  });
  assert.deepEqual(world.tenantSql().exec("SELECT snapshot_id FROM snapshot_requests").toArray(), []);
  assert.equal((await world.session(session.sessionId)).state, "Idle");

  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200, await revoked.clone().text());
  assert.equal((await world.session(session.sessionId)).state, "Stopping");
  assert.equal(host.take("SnapshotRequest").type, "SnapshotRequest");
  host.assertOpen("while the box is asked for its work");
  await world.tick(HOST_DRAIN_MS);
  await world.alarmStep();

  assert.equal((await host.closed()).code, CloseCode.Revoked);
  assert.equal((await world.session(session.sessionId)).state, "Failed");
  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "go on" }),
  );
  assert.equal(sent.status, 409);
  const problem = ProblemSchema.parse(await sent.json());
  assert.equal(problem.code, "SessionFailed");
  assert.match(
    problem.detail,
    /failed HostRevoked and takes no more turns: host box was revoked before the session moved off it/,
  );
});

test("a final revoke whose transcript read fails keeps its drain, and the next alarm settles the turn and the session", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "box", {
    protocolVersion: CHANNEL_PROTOCOL_NEWEST,
    heartbeatMs: DRAIN_HEARTBEAT_MS,
  });
  const session = await world.startSession({ prompt: "run past the drain limit", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200, await revoked.clone().text());
  const list = world.store.list.bind(world.store);
  let refusals = 1;
  t.mock.method(world.store, "list", async (options?: Parameters<typeof list>[0]) => {
    if (refusals > 0 && options?.prefix?.includes(session.sessionId)) {
      refusals -= 1;
      throw new Error("the transcript store is unreachable");
    }
    return list(options);
  });
  await world.tick(HOST_DRAIN_MS);

  await assert.rejects(world.alarmStep(), /the transcript store is unreachable/);
  assert.equal((await world.turn(offer.turnId)).state, "Running");
  assert.deepEqual(
    world
      .tenantSql()
      .exec("SELECT host_id FROM host_drains")
      .toArray()
      .map((row) => row.host_id),
    [host.hostId],
  );
  await world.restartTenant();
  await world.alarmStep();

  const failed = await world.turn(offer.turnId);
  assert.equal(failed.state === "Failed" && failed.reason, "HostRevoked");
  assert.equal((await world.session(session.sessionId)).state, "Failed");
  assert.deepEqual(world.tenantSql().exec("SELECT host_id FROM host_drains").toArray(), []);
});

test("a removal whose transcript read fails answers 500, keeps its drain armed, and the alarm settles the turn and the session", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "box", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  const session = await world.startSession({ prompt: "run while the host is removed", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  const list = world.store.list.bind(world.store);
  let refusals = 1;
  t.mock.method(world.store, "list", async (options?: Parameters<typeof list>[0]) => {
    if (refusals > 0 && options?.prefix?.includes(session.sessionId)) {
      refusals -= 1;
      throw new Error("the transcript store is unreachable");
    }
    return list(options);
  });

  const removed = await world.fetch(world.owner, "DELETE", `/v1/hosts/${host.hostId}`);
  assert.equal(removed.status, 500);
  assert.deepEqual(
    world
      .tenantSql()
      .exec("SELECT host_id FROM host_drains")
      .toArray()
      .map((row) => row.host_id),
    [host.hostId],
  );
  assert.equal(await world.alarmStep(), true);

  const failed = await world.turn(offer.turnId);
  assert.equal(failed.state === "Failed" && failed.reason, "HostRevoked");
  assert.equal((await world.session(session.sessionId)).state, "Failed");
  assert.deepEqual(world.tenantSql().exec("SELECT host_id FROM host_drains").toArray(), []);
});
