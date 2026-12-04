import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { PersonaSchema, ProblemSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";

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
