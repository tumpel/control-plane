import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { PersonaSchema, ProblemSchema, TenantEventSchema, TurnSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

const startOnHeldHost = async (t: TestContext, protocolVersion: number) => {
  const world = await World.open();
  t.after(() => world.close());
  const usage = { ...DEFAULT_USAGE, memoryBudgetMib: 36130, memoryHeldMib: 34816, memoryAvailableMib: 34787 };
  const host = await world.online(world.owner, "host-1", { protocolVersion, usage });
  const listed = await world.fetch(world.owner, "GET", "/v1/personas");
  const [persona] = PersonaSchema.array().parse(await listed.json());
  assert.ok(persona);
  const sized = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${persona.personaId}`,
    JSON.stringify({ boxMemoryMib: 4096 }),
  );
  assert.equal(sized.status, 200, await sized.clone().text());
  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({
      personaId: persona.personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "build it",
    }),
  );
  return { host, started };
};

test("a v43 host admits a 4096 MiB box with 34816 of 36130 MiB held", async (t) => {
  const { host, started } = await startOnHeldHost(t, 43);
  assert.equal(started.status, 200, await started.clone().text());
  assert.equal(host.takeOffer().boxMemoryMib, 4096);
});

test("a v42 host refuses a 4096 MiB box with 34816 of 36130 MiB held against its bare budget", async (t) => {
  const { started } = await startOnHeldHost(t, 42);
  assert.equal(started.status, 409);
  const problem = ProblemSchema.parse(await started.json());
  assert.equal(problem.code, "PoolExhausted");
  assert.match(
    problem.detail,
    /host-1 has a box memory reservation limit of 36130 MiB, its reported memory budget, its boxes reserve 34816 MiB of it, and the persona's boxes need 4096 MiB/,
  );
});

test("raising a v43 host's percentage offers a held turn and appends CapacityAvailable", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: 43 });
  const patch = (memoryOversubscriptionPercent: number) =>
    world.fetch(world.owner, "PATCH", `/v1/hosts/${host.hostId}`, JSON.stringify({ memoryOversubscriptionPercent }));
  assert.equal((await patch(0)).status, 200);
  const personaId = await mcpPersona(world);
  const foreman = await startBox(world, host, personaId, "plan the work", "Warm");
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["StartRefused", "CapacityAvailable"],
    crewTags: ["crew:x"],
  });
  const worker = await startBox(world, host, personaId, "start work", "Auto");
  await host.finishes(worker.offer);
  await host.dropsIdleBox(worker.offer);
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();
  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${worker.session.sessionId}/turns`,
    JSON.stringify({ prompt: "continue work" }),
  );
  assert.equal(sent.status, 200, await sent.clone().text());
  const held = TurnSchema.parse(await sent.json());
  const refused = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({
      personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "build part two",
      tags: ["crew:x"],
    }),
  );
  assert.equal(ProblemSchema.parse(await refused.json()).code, "PoolExhausted");
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
  const signals = async () => {
    const listed = await world.fetch(world.owner, "GET", "/v1/events?afterEventId=0&event=CapacityAvailable");
    assert.equal(listed.status, 200);
    return TenantEventSchema.array()
      .parse((await listed.json()).events)
      .map((event) => event.event === "CapacityAvailable" && { hostId: event.hostId, code: event.code });
  };
  assert.deepEqual(await signals(), []);

  assert.equal((await patch(25)).status, 200);
  await world.settle();
  assert.deepEqual(await signals(), [{ hostId: host.hostId, code: "PoolExhausted" }]);
  assert.equal(host.takeOffer().turnId, held.turnId);
});
