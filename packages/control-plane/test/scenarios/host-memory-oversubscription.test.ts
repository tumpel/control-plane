import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxDiskLimit, BoxMemoryLimit, HostSchema } from "@tumpel/schemas";
import { UNMETERED, World } from "./harness/world.ts";

test("a v42 host reads back its oversubscription percent, usage and channel, and fails a turn HostOutOfMemory", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: 42 });
  host.quiet();
  const readHost = async () => {
    const response = await world.fetch(world.owner, "GET", `/v1/hosts/${host.hostId}`);
    assert.equal(response.status, 200, await response.clone().text());
    return HostSchema.parse(await response.json());
  };
  await world.startSession({ prompt: "hold a box", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  host.report({ memoryBudgetMib: 36130, memoryHeldMib: 1000 });
  await world.runtime.settle();

  const read = await readHost();
  assert.equal(read.memoryOversubscriptionPercent, 25);
  assert.equal(read.presence, "Online");
  assert.deepEqual(read.presence === "Online" && [read.negotiatedChannelProtocol, read.usage], [
    42,
    {
      loadAverage: 0,
      memoryAvailableMib: 30000,
      diskBudgetMib: 1_000_000,
      diskHeldMib: BoxDiskLimit.DefaultMib,
      memoryBudgetMib: 36130,
      memoryHeldMib: BoxMemoryLimit.DefaultMib,
    },
  ]);

  await host.says({
    type: "TurnFailed",
    turnId: offer.turnId,
    reason: "HostOutOfMemory",
    detail: "the kernel killed the box's harness",
    failedAt: new Date().toISOString(),
  });
  const turn = await world.turn(offer.turnId);
  assert.equal(turn.state === "Failed" ? turn.reason : turn.state, "HostOutOfMemory");
});
