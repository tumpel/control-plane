import assert from "node:assert/strict";
import { test } from "node:test";
import { ArbiterSchema, PersonaSchema, ProblemSchema, SecretSetSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";
import { mcpPersona } from "./signal-fixtures.ts";
import { claimedForeman, tool } from "./trigger-fixtures.ts";

test("a person creates, reads, lists, replaces and deletes an arbiter, a taken name is refused Conflict, and a secret set an arbiter names is not deleted", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const send = (method: string, path: string, body?: unknown) =>
    world.fetch(world.owner, method, path, body === undefined ? undefined : JSON.stringify(body));
  const [persona] = PersonaSchema.array().parse(await (await send("GET", "/v1/personas")).json());
  assert.ok(persona);
  const madeSet = await send("POST", "/v1/secret-sets", { name: "typesafe", secrets: [] });
  assert.equal(madeSet.status, 200, await madeSet.clone().text());
  const { secretSetId: typesafeSet } = SecretSetSchema.parse(await madeSet.json());

  const before = world.rowsWritten(world.owner);
  const created = await send("POST", "/v1/arbiters", {
    name: "judge",
    provider: "OpenRouter",
    model: "typesafe/jev-1.14",
    secretSetId: persona.secretSetId,
  });
  assert.equal(created.status, 200, await created.clone().text());
  assert.equal(world.rowsWritten(world.owner) - before, 3);
  const arbiter = ArbiterSchema.parse(await created.json());
  assert.deepEqual(
    [arbiter.name, arbiter.provider, arbiter.model, arbiter.secretSetId],
    ["judge", "OpenRouter", "typesafe/jev-1.14", persona.secretSetId],
  );
  const path = `/v1/arbiters/${arbiter.arbiterId}`;
  assert.deepEqual(ArbiterSchema.parse(await (await send("GET", path)).json()), arbiter);
  assert.deepEqual(ArbiterSchema.array().parse(await (await send("GET", "/v1/arbiters")).json()), [arbiter]);

  const replaced = await send("PUT", path, {
    name: "jev",
    provider: "TypeSafe",
    model: "jev-latest",
    secretSetId: typesafeSet,
  });
  assert.equal(replaced.status, 200, await replaced.clone().text());
  const jev = ArbiterSchema.parse(await replaced.json());
  assert.deepEqual(
    [jev.arbiterId, jev.name, jev.provider, jev.model, jev.secretSetId, jev.createdAt],
    [arbiter.arbiterId, "jev", "TypeSafe", "jev-latest", typesafeSet, arbiter.createdAt],
  );

  const taken = await send("POST", "/v1/arbiters", {
    name: "jev",
    provider: "OpenRouter",
    model: "typesafe/jev-1.14",
    secretSetId: persona.secretSetId,
  });
  assert.equal(taken.status, 409, await taken.clone().text());
  assert.equal(ProblemSchema.parse(await taken.json()).code, "Conflict");
  const setInUse = await send("DELETE", `/v1/secret-sets/${typesafeSet}`);
  assert.equal(setInUse.status, 409, await setInUse.clone().text());
  assert.match(ProblemSchema.parse(await setInUse.json()).detail, /named by arbiter jev/);

  assert.equal((await send("DELETE", path)).status, 204);
  assert.equal((await send("GET", path)).status, 404);
  assert.equal((await send("DELETE", path)).status, 404);
  assert.equal((await send("DELETE", `/v1/secret-sets/${typesafeSet}`)).status, 204);
});

test("a turn names only a secret set of its session's persona on create and update, and is refused Forbidden for any other, even the one an arbiter already names", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const { token } = await claimedForeman(world, host, personaId);
  const persona = PersonaSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/personas/${personaId}`)).json(),
  );
  const madeSet = await world.fetch(
    world.owner,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({ name: "other", secrets: [] }),
  );
  assert.equal(madeSet.status, 200, await madeSet.clone().text());
  const { secretSetId: otherSet } = SecretSetSchema.parse(await madeSet.json());
  const judge = (name: string, secretSetId: string) => ({
    name,
    provider: "OpenRouter",
    model: "typesafe/jev-1.14",
    secretSetId,
  });

  const own = await tool(world, token, "tumpel_arbiter_create", judge("own", persona.secretSetId));
  assert.equal(own.ok, true, own.text);
  const { arbiterId: ownId } = ArbiterSchema.parse(JSON.parse(own.text));
  const foreign = await world.fetch(token, "POST", "/v1/arbiters", JSON.stringify(judge("foreign", otherSet)));
  assert.equal(foreign.status, 403, await foreign.clone().text());
  assert.equal(ProblemSchema.parse(await foreign.json()).code, "Forbidden");
  const moved = await world.fetch(token, "PUT", `/v1/arbiters/${ownId}`, JSON.stringify(judge("own", otherSet)));
  assert.equal(moved.status, 403, await moved.clone().text());
  assert.equal(ProblemSchema.parse(await moved.json()).code, "Forbidden");

  const byPerson = await world.fetch(world.owner, "POST", "/v1/arbiters", JSON.stringify(judge("person", otherSet)));
  assert.equal(byPerson.status, 200, await byPerson.clone().text());
  const { arbiterId: personId } = ArbiterSchema.parse(await byPerson.json());
  const renamed = await world.fetch(
    token,
    "PUT",
    `/v1/arbiters/${personId}`,
    JSON.stringify({ ...judge("renamed", otherSet), model: "typesafe/jev-1.15" }),
  );
  assert.equal(renamed.status, 403, await renamed.clone().text());
  assert.equal(ProblemSchema.parse(await renamed.json()).code, "Forbidden");
  const kept = ArbiterSchema.parse(await (await world.fetch(token, "GET", `/v1/arbiters/${personId}`)).json());
  assert.deepEqual([kept.name, kept.model], ["person", "typesafe/jev-1.14"]);

  const deleted = await tool(world, token, "tumpel_arbiter_delete", { arbiterId: ownId });
  assert.equal(deleted.ok, true, deleted.text);
  const listed = await tool(world, token, "tumpel_arbiter_list", {});
  assert.deepEqual(
    ArbiterSchema.array()
      .parse(JSON.parse(listed.text))
      .map(({ name }) => name),
    ["person"],
  );
});

test("a config apply that would delete a secret set an arbiter names is refused Conflict naming the arbiter and changes nothing", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const [persona] = PersonaSchema.array().parse(await (await world.fetch(world.owner, "GET", "/v1/personas")).json());
  assert.ok(persona);
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/arbiters",
    JSON.stringify({
      name: "judge",
      provider: "OpenRouter",
      model: "typesafe/jev-1.14",
      secretSetId: persona.secretSetId,
    }),
  );
  assert.equal(created.status, 200, await created.clone().text());

  const applied = await world.fetch(
    world.owner,
    "POST",
    "/v1/tenant-config/apply",
    JSON.stringify({
      config: { personas: [], secretSets: [], harnessPins: [], hosts: [] },
      files: [],
      secretValues: [],
      expiryValues: [],
    }),
  );
  assert.equal(applied.status, 409, await applied.clone().text());
  const refusal = ProblemSchema.parse(await applied.json());
  assert.equal(refusal.code, "Conflict");
  assert.match(refusal.detail, new RegExp(`secret set ${persona.secretSetId}, which arbiter judge names`));
  const personas = PersonaSchema.array().parse(await (await world.fetch(world.owner, "GET", "/v1/personas")).json());
  assert.deepEqual(
    personas.map(({ personaId }) => personaId),
    [persona.personaId],
  );
  const sets = SecretSetSchema.array().parse(await (await world.fetch(world.owner, "GET", "/v1/secret-sets")).json());
  assert.deepEqual(
    sets.map(({ secretSetId }) => secretSetId),
    [persona.secretSetId],
  );
});
