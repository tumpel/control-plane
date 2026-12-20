import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxDiskLimit, BoxMemoryLimit } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";

const BOX = BoxMemoryLimit.DefaultMib;
const DISK_BUDGET = BoxDiskLimit.DefaultMib / 2 + 2048;

test("a turn that evicts the only idle box of a host whose disk budget is under one box disk is offered once the host reports the box gone", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "small", {
    oversubscribed: true,
    usage: { ...DEFAULT_USAGE, diskBudgetMib: DISK_BUDGET },
  });

  const foreman = await world.startSession({ prompt: "plan the epic", tags: [] });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  await host.finishes(foremanTurn);
  await host.dropsIdleBox(foremanTurn);

  await world.startSession({ prompt: "review the plan", tags: [] });
  const reviewer = host.takeOffer();
  await host.claims(reviewer);
  await host.finishes(reviewer);
  host.report({ memoryHeldMib: BOX, diskHeldMib: 8192 });

  const sent = await world.sendTurn(foreman.sessionId, "resume the epic");
  assert.deepEqual(host.take("BoxTeardown"), {
    type: "BoxTeardown",
    sessionId: reviewer.sessionId,
    boxId: reviewer.boxId,
  });

  await host.dropsIdleBox(reviewer);
  assert.equal((await world.session(reviewer.sessionId)).state, "Stopped");
  assert.equal((await world.turn(sent.turnId)).state, "Offered");
  assert.equal(host.holds("TurnOffer"), false, "the host has not yet reported the evicted box's disk free");

  host.report({ memoryHeldMib: 0, diskHeldMib: 0 });
  await host.beats();

  const resumed = host.takeOffer();
  assert.deepEqual([resumed.turnId, resumed.sessionId], [sent.turnId, foreman.sessionId]);
});

test("a turn that evicts the only idle box fails when the disk budget falls below one box", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "small", {
    oversubscribed: true,
    usage: { ...DEFAULT_USAGE, diskBudgetMib: DISK_BUDGET },
  });

  const foreman = await world.startSession({ prompt: "plan the epic", tags: [] });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  await host.finishes(foremanTurn);
  await host.dropsIdleBox(foremanTurn);

  await world.startSession({ prompt: "review the plan", tags: [] });
  const reviewer = host.takeOffer();
  await host.claims(reviewer);
  await host.finishes(reviewer);
  host.report({ memoryHeldMib: BOX, diskHeldMib: 8192 });

  const sent = await world.sendTurn(foreman.sessionId, "resume the epic");
  host.take("BoxTeardown");
  await host.dropsIdleBox(reviewer);

  host.report({ memoryHeldMib: 0, diskHeldMib: 0, diskBudgetMib: DISK_BUDGET - 4096 });
  await host.beats();

  const failed = await world.turn(sent.turnId);
  assert.equal(failed.state, "Failed");
  assert.equal("reason" in failed ? failed.reason : null, "PoolExhausted");
  assert.equal(host.holds("TurnOffer"), false);
});
