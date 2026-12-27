import assert from "node:assert/strict";
import { after, test } from "node:test";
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
  const ran = await before.next("TurnOffer");
  await before.send({ type: "TurnClaim", turnId: ran.turnId, boxId: ran.boxId });
  await before.next("TurnClaimed");
  await before.send({
    type: "TurnFailed",
    turnId: ran.turnId,
    reason: "HarnessExited",
    detail: "ended",
    failedAt: iso(),
  });
  assert.equal((await sessionOf(sessionId)).state, "Idle");
  before.close();
  await env.HOST.getByName("restarts").untilClosed();

  const request = await turnRequests("restarts", "caller", Date.now());
  const cancelled = await sendAs(request, sessionId);
  assert.equal(cancelled.state, "Offered");
  await call("cancelTurn", { turnId: cancelled.turnId, cancelledBy: "a person", now: Date.now() });
  assert.equal((await turnOf(cancelled.turnId)).reason, "Cancelled");
  const waiting = await sendAs(request, sessionId);
  assert.equal(waiting.state, "Offered");

  const back = await connect("restarts", ["caller", sessionId], before.received());
  t.after(back.close);
  const { turnId, boxId } = await back.next("TurnOffer");
  assert.deepEqual([turnId, boxId], [waiting.turnId, ran.boxId]);
  await back.send({ type: "TurnClaim", turnId, boxId });
  await back.next("TurnClaimed");
  await back.send({ type: "TurnFailed", turnId, reason: "HarnessExited", detail: "ended", failedAt: iso() });
  const next = await sendAs(request, sessionId);
  assert.equal((await back.next("TurnOffer")).turnId, next.turnId);
});

test("a turn that waits for a host that is gone runs on another host when its work is stored", async (t) => {
  const { call, runTurn, start, sessionOf, connect, turnOf } = await openTenant("stored", [
    "home-stored",
    "other-stored",
  ]);
  const before = await connect("home-stored", []);
  const { sessionId } = await start();
  const ran = await before.next("TurnOffer");
  await before.send({ type: "TurnClaim", turnId: ran.turnId, boxId: ran.boxId });
  await before.next("TurnClaimed");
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
  await env.HOST.getByName("home-stored").untilClosed();

  const waiting = await sendAs(await turnRequests("stored", "caller", Date.now()), sessionId);
  await call("hostGone", { hostId: "home-stored", heardAt: iso() });
  assert.equal((await turnOf(waiting.turnId)).state, "Offered");
  const offer = await away.next("TurnOffer");
  assert.equal(offer.turnId, waiting.turnId);
  assert.notEqual(offer.boxId, ran.boxId);

  const back = await connect("home-stored", [], before.received());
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
  const ran = await before.next("TurnOffer");
  await before.send({ type: "TurnClaim", turnId: ran.turnId, boxId: ran.boxId });
  await before.next("TurnClaimed");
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
  await env.HOST.getByName("home-unstored").untilClosed();

  const waiting = await sendAs(await turnRequests("unstored", "caller", Date.now()), sessionId);
  await call("hostGone", { hostId: "home-unstored", heardAt: iso() });
  assert.equal((await turnOf(waiting.turnId)).state, "Unknown");

  const back = await connect("home-unstored", [], before.received());
  t.after(back.close);
  const { turnId, boxId } = await back.next("TurnOffer");
  assert.deepEqual([turnId, boxId], [waiting.turnId, ran.boxId]);
});

test("a turn whose host is marked gone during its offer moves on the next heartbeat of a quiet host", async (t) => {
  const { tenant, call, runTurn, start, sessionOf, connect, turnOf } = await openTenant("midway", [
    "home-midway",
    "other-midway",
  ]);
  const before = await connect("home-midway", []);
  const { sessionId } = await start();
  const ran = await before.next("TurnOffer");
  await before.send({ type: "TurnClaim", turnId: ran.turnId, boxId: ran.boxId });
  await before.next("TurnClaimed");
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
  await env.HOST.getByName("home-midway").untilClosed();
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
  assert.equal((await away.next("TurnOffer")).turnId, turnId);
});

test("a turn that waits for its restarting host ends HostRevoked when that host is revoked", async () => {
  const { call, runTurn, start, sessionOf, connect, turnOf } = await openTenant("revoked", ["revoked"]);
  await runTurn("caller", "revoked", 64);
  const before = await connect("revoked", ["caller"]);
  const { sessionId } = await start();
  const ran = await before.next("TurnOffer");
  await before.send({ type: "TurnClaim", turnId: ran.turnId, boxId: ran.boxId });
  await before.next("TurnClaimed");
  await before.send({
    type: "TurnFailed",
    turnId: ran.turnId,
    reason: "HarnessExited",
    detail: "ended",
    failedAt: iso(),
  });
  assert.equal((await sessionOf(sessionId)).state, "Idle");
  before.close();
  await env.HOST.getByName("revoked").untilClosed();

  const { turnId } = await sendAs(await turnRequests("revoked", "caller", Date.now()), sessionId);
  const now = Date.now();
  await call("revokeHost", { hostId: "revoked", hostName: "revoked", drainUntil: now, alreadyRevoked: false });
  const { state, reason, detail } = await turnOf(turnId);
  assert.deepEqual([state, reason], ["Failed", "HostRevoked"]);
  assert.match(detail ?? "", /this turn never ran; start a new session/);
});
