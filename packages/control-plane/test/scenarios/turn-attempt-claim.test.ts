import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";

test("a resumed turn requeued onto the same host rejects a claim for its old box", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);

  const other = await world.hostOnline("host-2");
  await other.reports({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  const { turnId } = await world.sendTurn(session.sessionId, "continue work");
  const old = host.takeOffer();
  assert.equal(old.turnId, turnId);

  await host.reports({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await host.says({
    type: "TurnFailed",
    turnId,
    reason: "HostUpdating",
    detail: "the supervisor is updating",
    failedAt: new Date().toISOString(),
  });
  assert.equal((await world.session(session.sessionId)).state, "Stopped");
  assert.equal((await world.turn(turnId)).state, "Offered");

  await host.reports({ memoryHeldMib: 0 });
  const current = host.takeOffer();
  assert.equal(current.turnId, turnId);
  assert.notEqual(current.boxId, old.boxId);
  const discard = { type: "BoxDiscard", sessionId: session.sessionId, boxId: old.boxId };
  assert.deepEqual(host.take("BoxDiscard"), discard);

  host.send({ type: "TurnClaim", turnId, boxId: old.boxId });
  await world.settle();
  assert.equal((await world.turn(turnId)).state, "Offered");
  assert.deepEqual(host.take("TurnWithdrawn"), { type: "TurnWithdrawn", turnId });
  assert.deepEqual(host.take("BoxDiscard"), discard);

  await host.claims(current);
  assert.equal((await world.turn(turnId)).state, "Running");
  await host.finishes(current);
  assert.equal((await world.turn(turnId)).state, "Completed");
});

test("a send that throws after delivery leaves the attempt standing, so the host's claim runs the turn on its warm box", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);

  const channel = world.hostChannel(host.hostId);
  const send = channel.send.bind(channel);
  t.mock.method(
    channel,
    "send",
    async (message: Parameters<typeof send>[0]) => {
      await send(message);
      throw new Error("the offer send failed after delivery");
    },
    { times: 1 },
  );
  const { turnId } = await world.sendTurn(session.sessionId, "continue work");
  const offer = host.takeOffer();
  assert.deepEqual([offer.turnId, offer.boxId], [turnId, first.boxId]);
  assert.equal((await world.turn(turnId)).state, "Offered");

  await host.claims(offer);
  assert.equal((await world.turn(turnId)).state, "Running");
  assert.equal(host.holds("TurnWithdrawn"), false);
});

test("a reconnect withdraws the unacked offer for a held turn", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const other = await world.hostOnline("host-2");
  const full = { ...DEFAULT_USAGE, memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib };
  await other.reports(full);
  host.quiet();

  const session = await world.startSession({ prompt: "start work", tags: [] });
  const { turnId } = host.takeOffer();
  const carried = host.carried();
  const seq = carried.sent + 1;
  host.raw({
    type: "Frame",
    seq,
    ack: carried.received - 1,
    message: {
      type: "TurnFailed",
      turnId,
      reason: "HostUpdating",
      detail: "the supervisor is updating",
      failedAt: new Date().toISOString(),
    },
  });
  await world.settle();
  assert.equal(host.acknowledgedSeq(), seq);
  assert.equal((await world.session(session.sessionId)).state, "Stopped");
  assert.equal((await world.turn(turnId)).state, "Offered");

  await host.closesSocket();
  const back = await world.reconnect(host, {
    carried: { received: carried.received - 1, sent: seq, held: [], turns: [] },
    usage: full,
  });
  back.quiet();
  assert.deepEqual(await back.next("TurnWithdrawn"), { type: "TurnWithdrawn", turnId });
  assert.equal(back.carried().received, carried.received);
  assert.equal((await world.turn(turnId)).state, "Offered");
});
