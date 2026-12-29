import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Channel } from "../../control-plane-test/test/channel.ts";
import { claimTurn, completeTurn, type TurnOffer } from "../../control-plane-test/test/turns.ts";
import { env, harness, openTenant } from "./hosted-tenant.ts";

after(() => harness.close());

const OFFLINE_MS = 60_000;
const NONE_HELD = { sessionIds: [], turnIds: [] };

const openAway = async (id: string, stored: boolean) => {
  const [home, other] = [`home-${id}`, `other-${id}`];
  const opened = await openTenant(id, [home, other]);
  const { tenant, call, start, connect } = opened;
  const before = await connect(home, []);
  const { sessionId } = await start();
  const ran = await claimTurn(before);
  await completeTurn(ran, before);
  const { snapshotId, storageKey } = await before.next("SnapshotRequest");
  if (stored) {
    await env.STORE.put(storageKey, "snapshot");
    await before.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
  } else {
    const failedAt = new Date().toISOString();
    await before.send({ type: "SnapshotFailed", snapshotId, reason: "UploadRejected", detail: "refused", failedAt });
  }
  const away = await connect(other, []);
  before.close();

  const by = { principalId: "principal", caller: { kind: "Person", principalId: "principal" }, now: Date.now() };
  const source = { kind: "GitHub", event: "push", conditions: [] };
  const triggers = [{ triggerId: "woken", source, prompt: "pushed" }];
  await call("setWakeTriggers", { sessionId, wakeName: "push", triggers, ...by });
  const { fired } = (await call("triggerFired", {
    triggerId: "woken",
    deliveryId: "delivery",
    fired: { kind: "Matched", prompt: "pushed", repository: "https://github.com/a/b" },
    now: await tenant().pass(0),
  })) as { fired: { kind: string } };
  assert.equal(fired.kind, "Sent");
  const { turns } = (await call("listTurns", { sessionId, limit: 1 })) as { turns: { turnId: string }[] };
  const [waiting = assert.fail("no turn waits")] = turns;
  const goOffline = async (): Promise<void> => {
    await tenant().pass(OFFLINE_MS);
    await away.beat(NONE_HELD);
  };
  const comeBack = (): Promise<Channel> => connect(home, [], before.line);
  return { ...opened, ran, away, waiting, goOffline, comeBack };
};

const offered = async (host: Channel): Promise<Pick<TurnOffer, "turnId" | "boxId">> => {
  const { turnId, boxId } = await claimTurn(host);
  return { turnId, boxId };
};

test("a wake that waits for a host that is gone runs on another host when its work is stored", async (t) => {
  const { ran, away, waiting, goOffline, comeBack } = await openAway("stored", true);
  t.after(away.close);
  await goOffline();
  const { turnId, boxId } = await offered(away);
  assert.equal(turnId, waiting.turnId);
  assert.notEqual(boxId, ran.boxId);

  const back = await comeBack();
  t.after(back.close);
  assert.equal((await back.next("BoxDiscard")).boxId, ran.boxId);
});

test("a wake that waits for a host that is gone stays on that host when its work is not stored", async (t) => {
  const { ran, away, waiting, goOffline, comeBack, turnOf } = await openAway("unstored", false);
  t.after(away.close);
  await goOffline();
  assert.equal((await turnOf(waiting.turnId)).state, "Unknown");

  const back = await comeBack();
  t.after(back.close);
  await back.beat({ sessionIds: [], turnIds: [] });
  assert.deepEqual(await offered(back), { turnId: waiting.turnId, boxId: ran.boxId });
});

test("a wake that waits for its restarting host ends HostRevoked when that host is revoked", async (t) => {
  const { call, away, waiting, turnOf } = await openAway("revoked", false);
  t.after(away.close);
  const host = { hostId: "home-revoked", hostName: "home-revoked" };
  await call("revokeHost", { ...host, drainUntil: Date.now(), alreadyRevoked: false });
  const { state, reason, detail } = await turnOf(waiting.turnId);
  assert.deepEqual([state, reason], ["Failed", "HostRevoked"]);
  assert.match(detail ?? "", /this turn never ran; start a new session/);
});
