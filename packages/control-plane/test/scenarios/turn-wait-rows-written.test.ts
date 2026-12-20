import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxMemoryLimit } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";

test("a turn waits for capacity and is offered with the same write counts as main", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "full", {
    usage: { ...DEFAULT_USAGE, memoryBudgetMib: BoxMemoryLimit.DefaultMib },
  });
  const session = await world.startSession({ prompt: "plan the epic", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);
  assert.equal((await world.session(session.sessionId)).state, "Stopped");

  await world.startSession({ prompt: "hold capacity", tags: [] });
  const crew = host.takeOffer();
  await host.claims(crew);
  await host.finishes(crew);

  const beforeWait = world.tenantRowsWritten();
  const waiting = await world.sendTurn(session.sessionId, "resume the epic");
  await world.settle();
  const wait = world.tenantRowsWritten() - beforeWait;
  assert.deepEqual(host.take("BoxTeardown"), { type: "BoxTeardown", sessionId: crew.sessionId, boxId: crew.boxId });
  assert.equal(host.holds("TurnOffer"), false);

  const beforeRelease = world.tenantRowsWritten();
  await host.dropsIdleBox(crew);
  await world.settle();
  const release = world.tenantRowsWritten() - beforeRelease;
  const offer = host.takeOffer();
  assert.deepEqual([offer.sessionId, offer.turnId], [session.sessionId, waiting.turnId]);
  assert.deepEqual({ wait, release }, { wait: 14, release: 16 });
});
