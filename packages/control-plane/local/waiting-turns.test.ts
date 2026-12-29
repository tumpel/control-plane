import assert from "node:assert/strict";
import { after, test } from "node:test";
import { claimTurn } from "../../control-plane-test/test/turns.ts";
import { env, harness, openTenant, RESULT, turnRequests } from "./hosted-tenant.ts";

after(() => harness.close());

const iso = (): string => new Date().toISOString();

const sendAs = async (
  request: Awaited<ReturnType<typeof turnRequests>>,
  sessionId: string,
): Promise<{ turnId: string; state: string }> => {
  const response = await request(`/v1/sessions/${sessionId}/turns`, { method: "POST", body: '{"prompt":"next"}' });
  assert.equal(response.status, 200);
  return (await response.json()) as { turnId: string; state: string };
};

test("a turn sent while its host restarts waits, can be cancelled, and is offered once when the host is back", async (t) => {
  const { call, runTurn, start, sessionOf, connect, turnOf } = await openTenant("restarts", ["restarts"]);
  await runTurn("caller", "restarts", 64);
  const before = await connect("restarts", ["caller"]);
  const { sessionId } = await start();
  const ran = await claimTurn(before);
  await before.send({
    type: "TurnFailed",
    turnId: ran.turnId,
    reason: "HarnessExited",
    detail: "ended",
    failedAt: iso(),
  });
  assert.equal((await sessionOf(sessionId)).state, "Idle");
  before.close();
  await before.closed;

  const request = await turnRequests("restarts", "caller", Date.now());
  const cancelled = await sendAs(request, sessionId);
  assert.equal(cancelled.state, "Offered");
  await call("cancelTurn", { turnId: cancelled.turnId, cancelledBy: "a person", now: Date.now() });
  assert.equal((await turnOf(cancelled.turnId)).reason, "Cancelled");
  const waiting = await sendAs(request, sessionId);
  assert.equal(waiting.state, "Offered");

  const back = await connect("restarts", ["caller", sessionId], before.line);
  t.after(back.close);
  const { turnId, boxId } = await claimTurn(back);
  assert.deepEqual([turnId, boxId], [waiting.turnId, ran.boxId]);
  await back.send({ type: "TurnFailed", turnId, reason: "HarnessExited", detail: "ended", failedAt: iso() });
  const next = await sendAs(request, sessionId);
  assert.equal((await claimTurn(back)).turnId, next.turnId);
});

test("a turn that waits for a host that is gone runs on another host when its work is stored", async (t) => {
  const { call, runTurn, start, sessionOf, connect, turnOf } = await openTenant("stored", [
    "home-stored",
    "other-stored",
  ]);
  const before = await connect("home-stored", []);
  const { sessionId } = await start();
  const ran = await claimTurn(before);
  await before.send({ type: "TurnRepositoryReady", turnId: ran.turnId });
  await before.send({ type: "TurnLines", turnId: ran.turnId, firstLineSeq: 1, lines: [RESULT] });
  await before.send({ type: "TurnComplete", turnId: ran.turnId, lastLineSeq: 1, completedAt: iso() });
  const { snapshotId, storageKey } = await before.next("SnapshotRequest");
  await env.STORE.put(storageKey, "snapshot");
  await before.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
  assert.equal((await sessionOf(sessionId)).state, "Idle");
  await runTurn("caller", "other-stored", 64);
  const away = await connect("other-stored", ["caller"]);
  t.after(away.close);
  before.close();
  await before.closed;

  const waiting = await sendAs(await turnRequests("stored", "caller", Date.now()), sessionId);
  await call("hostGone", { hostId: "home-stored", heardAt: iso() });
  assert.equal((await turnOf(waiting.turnId)).state, "Offered");
  const offer = await claimTurn(away);
  assert.equal(offer.turnId, waiting.turnId);
  assert.notEqual(offer.boxId, ran.boxId);

  const back = await connect("home-stored", [], before.line);
  t.after(back.close);
  assert.equal((await back.next("BoxDiscard")).boxId, ran.boxId);
});

test("a turn that waits for a host that is gone stays on that host when its work is not stored", async (t) => {
  const { call, runTurn, start, sessionOf, connect, turnOf } = await openTenant("unstored", [
    "home-unstored",
    "other-unstored",
  ]);
  const before = await connect("home-unstored", []);
  const { sessionId } = await start();
  const ran = await claimTurn(before);
  await before.send({ type: "TurnRepositoryReady", turnId: ran.turnId });
  await before.send({ type: "TurnLines", turnId: ran.turnId, firstLineSeq: 1, lines: [RESULT] });
  await before.send({ type: "TurnComplete", turnId: ran.turnId, lastLineSeq: 1, completedAt: iso() });
  const { snapshotId } = await before.next("SnapshotRequest");
  const reason = "UploadRejected";
  await before.send({ type: "SnapshotFailed", snapshotId, reason, detail: "refused", failedAt: iso() });
  assert.equal((await sessionOf(sessionId)).state, "Idle");
  await runTurn("caller", "other-unstored", 64);
  const away = await connect("other-unstored", ["caller"]);
  t.after(away.close);
  before.close();
  await before.closed;

  const waiting = await sendAs(await turnRequests("unstored", "caller", Date.now()), sessionId);
  await call("hostGone", { hostId: "home-unstored", heardAt: iso() });
  assert.equal((await turnOf(waiting.turnId)).state, "Unknown");

  const back = await connect("home-unstored", [], before.line);
  t.after(back.close);
  const { turnId, boxId } = await claimTurn(back);
  assert.deepEqual([turnId, boxId], [waiting.turnId, ran.boxId]);
});

test("a turn whose host is marked gone during its offer moves on the next heartbeat of a quiet host", async (t) => {
  const { tenant, call, runTurn, start, sessionOf, connect, turnOf } = await openTenant("midway", [
    "home-midway",
    "other-midway",
  ]);
  const before = await connect("home-midway", []);
  const { sessionId } = await start();
  const ran = await claimTurn(before);
  await before.send({ type: "TurnRepositoryReady", turnId: ran.turnId });
  await before.send({ type: "TurnLines", turnId: ran.turnId, firstLineSeq: 1, lines: [RESULT] });
  await before.send({ type: "TurnComplete", turnId: ran.turnId, lastLineSeq: 1, completedAt: iso() });
  const { snapshotId, storageKey } = await before.next("SnapshotRequest");
  await env.STORE.put(storageKey, "snapshot");
  await before.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
  assert.equal((await sessionOf(sessionId)).state, "Idle");
  await runTurn("caller", "other-midway", 64);
  const away = await connect("other-midway", ["caller"]);
  t.after(away.close);
  before.close();
  await before.closed;
  await away.beat({ sessionIds: ["caller"], turnIds: ["caller"] });

  const request = await turnRequests("midway", "caller", Date.now());
  await tenant().hold("Wake");
  const sending = sendAs(request, sessionId);
  await tenant().reached();
  await call("hostGone", { hostId: "home-midway", heardAt: iso() });
  await tenant().release();
  const { turnId } = await sending;
  assert.equal((await turnOf(turnId)).state, "Unknown");

  await away.beat({ sessionIds: ["caller"], turnIds: ["caller"] });
  assert.equal((await turnOf(turnId)).state, "Offered");
  assert.equal((await claimTurn(away)).turnId, turnId);
});

test("a turn that waits for its restarting host ends HostRevoked when that host is revoked", async () => {
  const { call, runTurn, start, sessionOf, connect, turnOf } = await openTenant("revoked", ["revoked"]);
  await runTurn("caller", "revoked", 64);
  const before = await connect("revoked", ["caller"]);
  const { sessionId } = await start();
  const ran = await claimTurn(before);
  await before.send({
    type: "TurnFailed",
    turnId: ran.turnId,
    reason: "HarnessExited",
    detail: "ended",
    failedAt: iso(),
  });
  assert.equal((await sessionOf(sessionId)).state, "Idle");
  before.close();
  await before.closed;

  const { turnId } = await sendAs(await turnRequests("revoked", "caller", Date.now()), sessionId);
  const now = Date.now();
  await call("revokeHost", { hostId: "revoked", hostName: "revoked", drainUntil: now, alreadyRevoked: false });
  const { state, reason, detail } = await turnOf(turnId);
  assert.deepEqual([state, reason], ["Failed", "HostRevoked"]);
  assert.match(detail ?? "", /this turn never ran; start a new session/);
});
