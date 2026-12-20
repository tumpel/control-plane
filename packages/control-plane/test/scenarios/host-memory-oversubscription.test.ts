import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxDiskLimit, BoxMemoryLimit, HostSchema } from "@tumpel/schemas";
import { CHANNEL_PROTOCOL_NEWEST } from "../../src/channel/protocol.ts";
import { UNMETERED, World } from "./harness/world.ts";

test("a host reads back its oversubscription percent, usage and channel, and a replayed TurnFailed HostOutOfMemory lands", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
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
    CHANNEL_PROTOCOL_NEWEST,
    {
      loadAverage: 0,
      memoryAvailableMib: 30000,
      diskBudgetMib: 10_000_000,
      diskHeldMib: BoxDiskLimit.DefaultMib,
      memoryBudgetMib: 36130,
      memoryHeldMib: BoxMemoryLimit.DefaultMib,
    },
  ]);

  const carried = host.carried();
  const pending = {
    type: "Frame" as const,
    seq: carried.sent + 1,
    ack: carried.received,
    message: {
      type: "TurnFailed" as const,
      turnId: offer.turnId,
      reason: "HostOutOfMemory" as const,
      detail: "the kernel killed the box's harness",
      failedAt: new Date().toISOString(),
    },
  };
  const reconnected = await world.reconnect(host, { carried: { ...carried, sent: pending.seq }, unacked: [pending] });
  await world.until(
    "the replayed TurnFailed acked",
    () => reconnected.unackedSeqs(),
    (seqs) => seqs.length === 0,
  );
  assert.equal(reconnected.welcomedVersion(), CHANNEL_PROTOCOL_NEWEST);
  const turn = await world.turn(offer.turnId);
  assert.equal(turn.state === "Failed" ? turn.reason : turn.state, "HostOutOfMemory");
});
