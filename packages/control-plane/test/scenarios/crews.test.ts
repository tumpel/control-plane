import assert from "node:assert/strict";
import { test } from "node:test";
import { ArbiterSchema, CrewSchema, PersonaSchema, PersonaSummarySchema, ProblemSchema } from "@tumpel/schemas";
import { listItems } from "../listed.ts";
import { TENANT_ID, World } from "./harness/world.ts";

test("a crew is created, read, listed, replaced and deleted with its members in order, and refuses a repeated pair, an unknown persona, an unknown arbiter and a taken name without writing", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const [foreman] = listItems(PersonaSummarySchema).parse(
    await (await world.fetch(world.owner, "GET", "/v1/personas")).json(),
  );
  assert.ok(foreman);
  const made = await world.fetch(
    world.owner,
    "POST",
    "/v1/personas",
    JSON.stringify({ name: "builder", harness: "ClaudeCode", secretSetId: foreman.secretSetId, connectorIds: [] }),
  );
  assert.equal(made.status, 200, await made.clone().text());
  const builder = PersonaSchema.parse(await made.json()).personaId;
  const opus = { personaId: builder, model: "claude-opus-5-5", description: "First builds of a feature" };
  const sonnet = { personaId: builder, model: "claude-sonnet-5-5", description: "Small follow-up fixes" };
  const sql = world.tenantStorage(TENANT_ID).sql;
  const memberRows = () => Number(sql.exec("SELECT count(*) AS n FROM crew_members").one().n);

  const written = world.rowsWritten(world.owner);
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/crews",
    JSON.stringify({
      name: "web",
      foremanPersonaId: foreman.personaId,
      members: [opus, sonnet],
      picker: { kind: "Foreman" },
    }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  assert.equal(world.rowsWritten(world.owner) - written, 11);
  const crew = CrewSchema.parse(await created.json());
  assert.deepEqual(crew.members, [opus, sonnet]);
  assert.deepEqual(crew.picker, { kind: "Foreman" });
  const path = `/v1/crews/${crew.crewId}`;
  assert.deepEqual(CrewSchema.parse(await (await world.fetch(world.owner, "GET", path)).json()), crew);
  assert.deepEqual(listItems(CrewSchema).parse(await (await world.fetch(world.owner, "GET", "/v1/crews")).json()), [
    crew,
  ]);

  const replaced = await world.fetch(
    world.owner,
    "PUT",
    path,
    JSON.stringify({ name: "frontend", foremanPersonaId: builder, members: [sonnet], picker: { kind: "Foreman" } }),
  );
  assert.equal(replaced.status, 200, await replaced.clone().text());
  const read = CrewSchema.parse(await (await world.fetch(world.owner, "GET", path)).json());
  assert.equal(read.name, "frontend");
  assert.equal(read.foremanPersonaId, builder);
  assert.deepEqual(read.members, [sonnet]);

  const refusals: [string, string, object, number, string, string][] = [
    ["POST", "/v1/crews", { name: "twice", members: [opus, sonnet, opus] }, 400, "InvalidRequest", "claude-opus-5-5"],
    ["PUT", path, { name: "frontend", members: [sonnet, sonnet] }, 400, "InvalidRequest", "claude-sonnet-5-5"],
    [
      "POST",
      "/v1/crews",
      { name: "ghost", members: [{ ...opus, personaId: "prs-missing" }] },
      404,
      "NotFound",
      "prs-missing",
    ],
    ["POST", "/v1/crews", { name: "frontend", members: [opus] }, 409, "Conflict", "frontend"],
    ["PUT", "/v1/crews/crw-missing", { name: "frontend", members: [opus] }, 404, "NotFound", "crw-missing"],
  ];
  for (const [method, target, body, status, code, named] of refusals) {
    const refused = await world.fetch(
      world.owner,
      method,
      target,
      JSON.stringify({ foremanPersonaId: foreman.personaId, picker: { kind: "Foreman" }, ...body }),
    );
    assert.equal(refused.status, status, await refused.clone().text());
    const problem = ProblemSchema.parse(await refused.json());
    assert.equal(problem.code, code);
    assert.match(problem.detail, new RegExp(named));
  }
  const arbiter = await world.fetch(
    world.owner,
    "POST",
    "/v1/crews",
    JSON.stringify({
      name: "ruled",
      foremanPersonaId: builder,
      members: [opus],
      picker: { kind: "Arbiter", arbiterId: "arb-1" },
    }),
  );
  assert.equal(arbiter.status, 404, await arbiter.clone().text());
  assert.match(ProblemSchema.parse(await arbiter.json()).detail, /arb-1/);
  assert.equal(memberRows(), 1);
  assert.deepEqual(CrewSchema.parse(await (await world.fetch(world.owner, "GET", path)).json()), read);

  const deleted = await world.fetch(world.owner, "DELETE", path);
  assert.equal(deleted.status, 204, await deleted.clone().text());
  assert.equal((await world.fetch(world.owner, "GET", path)).status, 404);
  assert.equal(memberRows(), 0);
});

test("deleting a persona a crew names as member or foreman is refused Conflict naming the crews, and succeeds once the crews are gone", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const [existing] = listItems(PersonaSummarySchema).parse(
    await (await world.fetch(world.owner, "GET", "/v1/personas")).json(),
  );
  assert.ok(existing);
  const persona = async (name: string) => {
    const made = await world.fetch(
      world.owner,
      "POST",
      "/v1/personas",
      JSON.stringify({ name, harness: "ClaudeCode", secretSetId: existing.secretSetId, connectorIds: [] }),
    );
    assert.equal(made.status, 200, await made.clone().text());
    return PersonaSchema.parse(await made.json()).personaId;
  };
  const tester = await persona("tester");
  const lead = await persona("lead");
  const crew = async (name: string, foremanPersonaId: string) => {
    const created = await world.fetch(
      world.owner,
      "POST",
      "/v1/crews",
      JSON.stringify({
        name,
        foremanPersonaId,
        members: [{ personaId: tester, model: "claude-haiku-5-5", description: "One-shot test runs" }],
        picker: { kind: "Foreman" },
      }),
    );
    assert.equal(created.status, 200, await created.clone().text());
    return CrewSchema.parse(await created.json()).crewId;
  };
  const web = await crew("web", lead);
  const api = await crew("api", existing.personaId);

  for (const [personaId, named] of [
    [tester, "crew api, web"],
    [lead, "crew web"],
  ] as const) {
    const refused = await world.fetch(world.owner, "DELETE", `/v1/personas/${personaId}`);
    assert.equal(refused.status, 409, await refused.clone().text());
    const problem = ProblemSchema.parse(await refused.json());
    assert.equal(problem.code, "Conflict");
    assert.match(problem.detail, new RegExp(named));
  }

  for (const crewId of [web, api]) {
    assert.equal((await world.fetch(world.owner, "DELETE", `/v1/crews/${crewId}`)).status, 204);
  }
  for (const personaId of [tester, lead]) {
    const deleted = await world.fetch(world.owner, "DELETE", `/v1/personas/${personaId}`);
    assert.equal(deleted.status, 204, await deleted.clone().text());
  }
});

test("a crew round-trips the Arbiter picker and back to Foreman, a missing arbiter writes nothing, and deleting a named arbiter is refused Conflict naming the crews", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const [foreman] = listItems(PersonaSummarySchema).parse(
    await (await world.fetch(world.owner, "GET", "/v1/personas")).json(),
  );
  assert.ok(foreman);
  const send = (method: string, target: string, body?: object) =>
    world.fetch(world.owner, method, target, body === undefined ? undefined : JSON.stringify(body));
  const made = await send("POST", "/v1/arbiters", {
    name: "judge",
    provider: "OpenRouter",
    model: "typesafe/jev-1.14",
    secretSetId: foreman.secretSetId,
  });
  assert.equal(made.status, 200, await made.clone().text());
  const { arbiterId } = ArbiterSchema.parse(await made.json());
  const ruled = { kind: "Arbiter", arbiterId };
  const crew = (name: string, picker: object) => ({
    name,
    foremanPersonaId: foreman.personaId,
    members: [{ personaId: foreman.personaId, model: "claude-sonnet-5-5", description: "Small follow-up fixes" }],
    picker,
  });
  const sql = world.tenantStorage(TENANT_ID).sql;
  const arbiterRows = () => Number(sql.exec("SELECT count(*) AS n FROM crew_arbiters").one().n);

  const created = await send("POST", "/v1/crews", crew("web", ruled));
  assert.equal(created.status, 200, await created.clone().text());
  const web = CrewSchema.parse(await created.json());
  assert.deepEqual(web.picker, ruled);
  const path = `/v1/crews/${web.crewId}`;
  assert.deepEqual(CrewSchema.parse(await (await send("GET", path)).json()), web);
  const api = CrewSchema.parse(await (await send("POST", "/v1/crews", crew("api", ruled))).json());

  const refused = await send("DELETE", `/v1/arbiters/${arbiterId}`);
  assert.equal(refused.status, 409, await refused.clone().text());
  const problem = ProblemSchema.parse(await refused.json());
  assert.equal(problem.code, "Conflict");
  assert.match(problem.detail, /crew api, web/);

  const missing = await send("PUT", path, crew("web", { kind: "Arbiter", arbiterId: "arb-missing" }));
  assert.equal(missing.status, 404, await missing.clone().text());
  assert.match(ProblemSchema.parse(await missing.json()).detail, /arb-missing/);
  assert.deepEqual(CrewSchema.parse(await (await send("GET", path)).json()), web);

  for (const { crewId, name } of [web, api]) {
    const replaced = await send("PUT", `/v1/crews/${crewId}`, crew(name, { kind: "Foreman" }));
    assert.equal(replaced.status, 200, await replaced.clone().text());
    assert.deepEqual(CrewSchema.parse(await replaced.json()).picker, { kind: "Foreman" });
  }
  assert.deepEqual(
    listItems(CrewSchema)
      .parse(await (await send("GET", "/v1/crews")).json())
      .map(({ picker }) => picker),
    [{ kind: "Foreman" }, { kind: "Foreman" }],
  );
  assert.equal(arbiterRows(), 0);
  assert.equal((await send("DELETE", `/v1/arbiters/${arbiterId}`)).status, 204);
});
