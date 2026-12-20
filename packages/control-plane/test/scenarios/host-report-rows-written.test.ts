import assert from "node:assert/strict";
import { test } from "node:test";
import { World } from "./harness/world.ts";

test("a heartbeat that names every turn and box the host holds writes no tenant row", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.hostOnline("host-1");
  host.quiet();
  await world.startSession({ prompt: "run while the host reports", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.beats({ heldTurnIds: [offer.turnId], heldSessionIds: [offer.sessionId] });
  const start = world.tenantRowsWritten();

  for (let beat = 1; beat <= 5; beat++) {
    await world.passes(1_000);
    await host.beats({ heldTurnIds: [offer.turnId], heldSessionIds: [offer.sessionId] });
  }

  assert.equal(world.tenantRowsWritten() - start, 0);
  assert.equal((await world.turn(offer.turnId)).state, "Running");
});
