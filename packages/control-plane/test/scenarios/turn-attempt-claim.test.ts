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
