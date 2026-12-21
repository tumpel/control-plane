import assert from "node:assert/strict";
import { test } from "node:test";
import { SteerSchema } from "@tumpel/schemas";
import { listItems } from "../listed.ts";
import { TENANT_ID, World } from "./harness/world.ts";

test("a turn can take a steer and complete within main's write counts", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const written: Record<string, number> = {};
  const measure = async <T>(step: string, run: () => Promise<T>): Promise<T> => {
    const before = world.tenantRowsWritten();
    const result = await run();
    await world.settle();
    written[step] = world.tenantRowsWritten() - before;
    return result;
  };

  const session = await measure("start", () => world.startSession({ prompt: "explain the plan", tags: [] }));
  const offer = host.takeOffer();
  await measure("claim", () => host.claims(offer));
  assert.equal((await world.turn(offer.turnId)).state, "Running");

  const path = `/v1/turns/${offer.turnId}/steers`;
  const prompt = "include the schedule";
  const steer = await measure("queue a steer", async () => {
    const response = await world.fetch(world.owner, "POST", path, JSON.stringify({ prompt }));
    assert.equal(response.status, 200, await response.clone().text());
    return SteerSchema.parse(await response.json());
  });
  assert.equal(steer.state, "Pending");

  const taken = await measure("deliver the steer", () =>
    world.call("takeSteers", { tenantId: TENANT_ID, turnId: offer.turnId, now: Date.now() }),
  );
  assert.deepEqual(taken, { taken: { kind: "Taken", prompts: [prompt] } });
  const listed = await world.fetch(world.owner, "GET", path);
  assert.equal(listed.status, 200, await listed.clone().text());
  assert.deepEqual(listItems(SteerSchema).parse(await listed.json()), [{ ...steer, state: "Delivered" }]);

  await measure("complete", () => host.finishes(offer));
  assert.equal((await world.turn(offer.turnId)).state, "Completed");
  assert.equal((await world.session(session.sessionId)).state, "Idle");
  assert.deepEqual(written, { start: 37, claim: 11, "queue a steer": 3, "deliver the steer": 1, complete: 28 });
});
