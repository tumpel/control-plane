import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { ProblemSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

const UNDER_FLOOR = 4095;

const idleForemenOnPressedHost = async (t: TestContext, n: number) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", {
    usage: { ...DEFAULT_USAGE, memoryBudgetMib: 200_000, memoryAvailableMib: 200_000 },
  });
  const personaId = await mcpPersona(world);
  const cold = await startBox(world, host, personaId, "wait for room", "Auto", ["crew:x"]);
  await host.finishes(cold.offer);
  await host.dropsIdleBox(cold.offer);
  const victim = await startBox(world, host, personaId, "end before the foremen", "Auto");
  await host.finishes(victim.offer);
  await world.tick(1000);
  const foremen = [];
  for (let index = 0; index < n; index++) {
    const foreman = await startBox(world, host, personaId, "plan the work", "Warm");
    await host.finishes(foreman.offer);
    await world.subscribe(foreman.session, {
      prompt: "Continue the work",
      goal: "Land the work",
      events: ["StartRefused", "CapacityAvailable", "TurnCompleted"],
      crewTags: ["crew:x"],
    });
    foremen.push(foreman.session.sessionId);
  }
  host.report({ memoryAvailableMib: UNDER_FLOOR });
  await world.settle();
  assert.deepEqual(
    host.take("BoxSuspend"),
    { type: "BoxSuspend", sessionId: victim.session.sessionId, boxId: victim.offer.boxId },
    "memory pressure suspends the Idle box whose turn ended first, and no Foreman's",
  );
  return { world, host, foremen, cold };
};

for (const [n, refusalBudget] of [
  [1, 33],
  [10, 312],
  [50, 1552],
] as const) {
  test(`a matched refusal offers a delivery to each of ${n} idle Foremen`, async (t) => {
    const { world, host, foremen, cold } = await idleForemenOnPressedHost(t, n);
    const sql = world.tenantSql();
    const count = (): number => Number(sql.exec("SELECT COUNT(*) AS count FROM events").one().count);
    const eventsBefore = count();
    const before = world.tenantRowsWritten();
    const refused = await world.fetch(
      world.owner,
      "POST",
      `/v1/sessions/${cold.session.sessionId}/turns`,
      JSON.stringify({ prompt: "resume crew work" }),
    );
    assert.equal(refused.status, 409, await refused.clone().text());
    assert.equal(ProblemSchema.parse(await refused.json()).code, "PoolExhausted");
    assert.equal(world.tenantRowsWritten() - before, refusalBudget);
    assert.equal(count(), eventsBefore + 1);
    assert.equal(sql.exec("SELECT COUNT(*) AS count FROM subscription_room_waits").one().count, n);
    const offers = Array.from({ length: n }, () => host.takeOffer());
    assert.deepEqual(new Set(offers.map(({ sessionId }) => sessionId)), new Set(foremen));

    if (n === 50) {
      for (const offer of offers) {
        await host.claims(offer);
        await host.finishes(offer);
      }
      const stopEvents = count();
      const stopBefore = world.tenantRowsWritten();
      host.report({ memoryAvailableMib: DEFAULT_USAGE.memoryAvailableMib });
      await world.settle();
      assert.equal(world.tenantRowsWritten() - stopBefore, 1455);
      assert.equal(count(), stopEvents + 1);
      assert.equal(
        sql
          .exec("SELECT COUNT(*) AS count FROM events WHERE json_extract(payload, '$.event') = 'CapacityAvailable'")
          .one().count,
        1,
      );
      const signaled = Array.from({ length: 50 }, () => host.takeOffer());
      assert.deepEqual(new Set(signaled.map(({ sessionId }) => sessionId)), new Set(foremen));
      assert.ok(signaled.every(({ prompt }) => prompt.includes('"event":"CapacityAvailable"')));
    }
  });
}
