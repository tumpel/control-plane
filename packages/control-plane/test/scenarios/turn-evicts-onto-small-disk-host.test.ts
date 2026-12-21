import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxDiskLimit, BoxMemoryLimit } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";

const BOX = BoxMemoryLimit.DefaultMib;
const DISK_BUDGET = BoxDiskLimit.DefaultMib / 2 + 2048;

test("a host short of disk suspends no idle box for a turn, because a suspended box keeps its disk", async (t) => {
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
  await world.settle();

  await world.call("sendTurn", {
    tenantId: TENANT_ID,
    sessionId: foreman.sessionId,
    send: { prompt: "resume the epic" },
    caller: { kind: "Person", principalId: PRINCIPAL_ID },
    hosts: await world.hostRecords(),
    now: Date.now(),
  });

  assert.equal(host.holds("BoxSuspend"), false);
  assert.equal(host.holds("TurnOffer"), false);
  assert.equal((await world.session(reviewer.sessionId)).state, "Idle");
});

test("a turn suspends the only idle box of a host short of memory and is offered once BoxSuspended frees its memory and keeps its disk", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "small", {
    usage: { ...DEFAULT_USAGE, memoryBudgetMib: BOX },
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
  await world.settle();

  const sent = await world.sendTurn(foreman.sessionId, "resume the epic");
  assert.deepEqual(host.take("BoxSuspend"), {
    type: "BoxSuspend",
    sessionId: reviewer.sessionId,
    boxId: reviewer.boxId,
  });
  assert.equal(host.holds("TurnOffer"), false, "the turn waits for the suspended box's report");

  await host.says({
    type: "BoxSuspended",
    sessionId: reviewer.sessionId,
    boxId: reviewer.boxId,
    diskBytes: 8192 * 1024 * 1024,
  });
  assert.equal((await world.session(reviewer.sessionId)).state, "Suspended");
  host.report({ memoryHeldMib: 0, diskHeldMib: 8192 });
  await host.beats();

  const resumed = host.takeOffer();
  assert.deepEqual([resumed.turnId, resumed.sessionId], [sent.turnId, foreman.sessionId]);
});
