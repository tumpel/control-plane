import assert from "node:assert/strict";
import { test } from "node:test";
import { ProblemSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

test("capacity fires only when a waiting box size fits, once, and that start is placed", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const big = await startBox(world, host, personaId, "plan the big work", "Warm");
  await host.finishes(big.offer);
  const bigSubscription = await world.subscribe(big.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["CapacityAvailable"],
    crewTags: ["crew:big"],
  });
  const small = await startBox(world, host, personaId, "plan the small work", "Warm");
  await host.finishes(small.offer);
  const smallSubscription = await world.subscribe(small.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["CapacityAvailable"],
    crewTags: ["crew:small"],
  });
  const crew = await startBox(world, host, personaId, "build the work", "Warm");
  await host.finishes(crew.offer);
  host.report({ memoryBudgetMib: 7_864 });
  await world.settle();
  const start = async (boxMemoryMib: number, tag: string): Promise<Response> => {
    const sized = await world.fetch(
      world.owner,
      "PATCH",
      `/v1/personas/${personaId}`,
      JSON.stringify({ boxMemoryMib }),
    );
    assert.equal(sized.status, 200, await sized.clone().text());
    return world.fetch(
      world.owner,
      "POST",
      "/v1/sessions",
      JSON.stringify({
        personaId,
        repository: "https://github.com/acme/app",
        model: "opus",
        prompt: "build crew work",
        tags: [tag],
      }),
    );
  };
  for (const [boxMemoryMib, tag] of [
    [4_096, "crew:big"],
    [2_048, "crew:small"],
  ] as const) {
    const refused = await start(boxMemoryMib, tag);
    assert.equal(refused.status, 409, await refused.clone().text());
    assert.equal(ProblemSchema.parse(await refused.json()).code, "PoolExhausted");
  }
  const sql = world.tenantSql();
  const waits = () =>
    sql
      .exec(
        `SELECT w.subscription_id, z.box_memory_mib FROM subscription_room_waits AS w
        JOIN subscription_room_wait_sizes AS z ON z.subscription_id = w.subscription_id ORDER BY z.box_memory_mib`,
      )
      .toArray()
      .map((row) => [row.subscription_id, row.box_memory_mib]);
  assert.deepEqual(waits(), [
    [smallSubscription.subscriptionId, 2_048],
    [bigSubscription.subscriptionId, 4_096],
  ]);
  const signals = (): number =>
    Number(
      sql
        .exec("SELECT COUNT(*) AS count FROM events WHERE json_extract(payload, '$.event') = 'CapacityAvailable'")
        .one().count,
    );

  host.report({ memoryHeldMib: 512 });
  await world.settle();
  host.report({ memoryHeldMib: 0 });
  await world.settle();
  assert.equal(signals(), 0);
  assert.equal(host.holds("TurnOffer"), false);

  await host.dropsIdleBox(crew.offer);
  assert.equal(signals(), 1);
  const capacity = host.takeOffer();
  assert.equal(capacity.sessionId, small.session.sessionId);
  assert.match(capacity.prompt, /"event":"CapacityAvailable"/);
  assert.equal(host.holds("TurnOffer"), false);
  assert.deepEqual(waits(), [[bigSubscription.subscriptionId, 4_096]]);

  const retried = await start(2_048, "crew:small");
  assert.equal(retried.status, 200, await retried.clone().text());
  const offer = host.takeOffer();
  assert.equal(offer.boxMemoryMib, 2_048);
  assert.notEqual(offer.sessionId, small.session.sessionId);
  assert.equal(signals(), 1);
});

test("a waiting Foreman's own idle Auto box does not wake it until room frees elsewhere", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await startBox(world, host, personaId, "plan the work", "Auto");
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["CapacityAvailable"],
    crewTags: ["crew:x"],
  });
  const crew = await startBox(world, host, personaId, "build the work", "Warm");
  await host.finishes(crew.offer);
  host.report({ memoryBudgetMib: 4_096 });
  await world.settle();
  const refused = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({
      personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "build more work",
      tags: ["crew:x"],
    }),
  );
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.equal(ProblemSchema.parse(await refused.json()).code, "PoolExhausted");
  const sql = world.tenantSql();
  const signals = (): number =>
    Number(
      sql
        .exec("SELECT COUNT(*) AS count FROM events WHERE json_extract(payload, '$.event') = 'CapacityAvailable'")
        .one().count,
    );

  await host.finishes(foreman.offer);
  assert.equal((await world.session(foreman.session.sessionId)).state, "Idle");
  assert.equal(signals(), 0);
  assert.equal(host.holds("TurnOffer"), false);

  await host.dropsIdleBox(crew.offer);
  assert.equal(signals(), 1);
  const capacity = host.takeOffer();
  assert.equal(capacity.sessionId, foreman.session.sessionId);
  assert.match(capacity.prompt, /"event":"CapacityAvailable"/);
});

test("a wait armed before sizes were stored gets one release on the next freed room", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await startBox(world, host, personaId, "plan the work", "Warm");
  await host.finishes(foreman.offer);
  const subscription = await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["CapacityAvailable"],
    crewTags: ["crew:x"],
  });
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();
  const sql = world.tenantSql();
  sql.exec("INSERT INTO subscription_room_waits (subscription_id) VALUES (?)", subscription.subscriptionId);
  const signals = (): number =>
    Number(
      sql
        .exec("SELECT COUNT(*) AS count FROM events WHERE json_extract(payload, '$.event') = 'CapacityAvailable'")
        .one().count,
    );

  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib - 512 });
  await world.settle();
  assert.equal(signals(), 1);
  const capacity = host.takeOffer();
  assert.equal(capacity.sessionId, foreman.session.sessionId);
  assert.match(capacity.prompt, /"event":"CapacityAvailable"/);
  assert.equal(sql.exec("SELECT COUNT(*) AS count FROM subscription_room_waits").one().count, 0);

  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib - 1_024 });
  await world.settle();
  assert.equal(signals(), 1);
});
