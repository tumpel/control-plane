import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { PersonaSchema, ProblemSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";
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
    /host-1 gives boxes 36130 MiB of memory and its boxes hold 34816 MiB of it, and the persona's boxes need 4096 MiB/,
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
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();
  const held = await world.sendTurn(session.sessionId, "continue work");
  assert.deepEqual(
    await world.call("recordStartRefusal", {
      tenantId: TENANT_ID,
      refusal: { code: "PoolExhausted", detail: "The host has no room." },
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      personaId,
      model: "opus",
      requestedTags: ["crew:x"],
      now: Date.now(),
    }),
    { kind: "Recorded" },
  );
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
  const signals = () =>
    world
      .tenantSql()
      .exec("SELECT COUNT(*) AS count FROM events WHERE json_extract(payload, '$.event') = 'CapacityAvailable'")
      .one().count;
  assert.equal(signals(), 0);

  assert.equal((await patch(25)).status, 200);
  await world.settle();
  assert.equal(signals(), 1);
  assert.equal(host.takeOffer().turnId, held.turnId);
});
