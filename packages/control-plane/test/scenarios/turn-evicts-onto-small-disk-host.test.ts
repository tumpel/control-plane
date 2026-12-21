import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxDiskLimit } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { type Host, type TurnOffer, World } from "./harness/world.ts";

const DISK_BUDGET = BoxDiskLimit.DefaultMib / 2 + 2048;
const RETAINED_MIB = BoxDiskLimit.DefaultMib;
const IDLE_SECONDS = 60;

const idlesAfter = async (world: World, idleSeconds: number): Promise<void> => {
  const timeouts = await world.fetch(world.owner, "PUT", "/v1/session-lifecycle", JSON.stringify({ idleSeconds }));
  assert.equal(timeouts.status, 200, await timeouts.clone().text());
};

const suspends = async (world: World, host: Host, offer: TurnOffer): Promise<void> => {
  await world.tick(IDLE_SECONDS * 1000);
  assert.ok(await world.alarmStep());
  assert.deepEqual(await host.next("BoxSuspend"), {
    type: "BoxSuspend",
    sessionId: offer.sessionId,
    boxId: offer.boxId,
  });
  await host.says({
    type: "BoxSuspended",
    sessionId: offer.sessionId,
    boxId: offer.boxId,
    diskBytes: RETAINED_MIB * 1024 ** 2,
  });
  assert.equal((await world.session(offer.sessionId)).state, "Suspended");
};

test("a turn that tears down the only retained disk of a host whose disk budget is under one box disk is offered once the host reports the disk gone", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "small", {
    oversubscribed: true,
    usage: { ...DEFAULT_USAGE, diskBudgetMib: DISK_BUDGET },
  });
  await idlesAfter(world, IDLE_SECONDS);

  const foreman = await world.startSession({ prompt: "plan the epic", tags: [] });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  await host.finishes(foremanTurn);
  await host.dropsIdleBox(foremanTurn);

  await world.startSession({ prompt: "review the plan", tags: [] });
  const reviewer = host.takeOffer();
  await host.claims(reviewer);
  await host.finishes(reviewer);
  await suspends(world, host, reviewer);
  host.report({ memoryHeldMib: 0, diskHeldMib: 0, suspendedDiskMib: RETAINED_MIB });

  const sent = await world.sendTurn(foreman.sessionId, "resume the epic");
  assert.deepEqual(host.take("BoxTeardown"), {
    type: "BoxTeardown",
    sessionId: reviewer.sessionId,
    boxId: reviewer.boxId,
  });

  await host.dropsIdleBox(reviewer);
  assert.equal((await world.session(reviewer.sessionId)).state, "Stopped");
  assert.equal((await world.turn(sent.turnId)).state, "Offered");
  assert.equal(host.holds("TurnOffer"), false, "the host has not yet reported the deleted disk free");

  host.report({ suspendedDiskMib: 0 });
  await host.beats();

  const resumed = host.takeOffer();
  assert.deepEqual([resumed.turnId, resumed.sessionId], [sent.turnId, foreman.sessionId]);
});

test("a turn that tears down the only retained disk fails when the disk budget falls below one box", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "small", {
    oversubscribed: true,
    usage: { ...DEFAULT_USAGE, diskBudgetMib: DISK_BUDGET },
  });
  await idlesAfter(world, IDLE_SECONDS);

  const foreman = await world.startSession({ prompt: "plan the epic", tags: [] });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  await host.finishes(foremanTurn);
  await host.dropsIdleBox(foremanTurn);

  await world.startSession({ prompt: "review the plan", tags: [] });
  const reviewer = host.takeOffer();
  await host.claims(reviewer);
  await host.finishes(reviewer);
  await suspends(world, host, reviewer);
  host.report({ memoryHeldMib: 0, diskHeldMib: 0, suspendedDiskMib: RETAINED_MIB });

  const sent = await world.sendTurn(foreman.sessionId, "resume the epic");
  host.take("BoxTeardown");
  await host.dropsIdleBox(reviewer);

  host.report({ suspendedDiskMib: 0, diskBudgetMib: DISK_BUDGET - 4096 });
  await host.beats();

  const failed = await world.turn(sent.turnId);
  assert.equal(failed.state, "Failed");
  assert.equal("reason" in failed ? failed.reason : null, "PoolExhausted");
  assert.equal(host.holds("TurnOffer"), false);
});
