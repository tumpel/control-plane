import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, StartedSessionSchema } from "@tumpel/schemas";
import { SessionPageSchema } from "@tumpel/session-list-schemas";
import { World } from "./harness/world.ts";
import { tool } from "./trigger-fixtures.ts";

test("session list keeps only the sessions of one persona, placed and queued alike", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const listed = await world.fetch(world.owner, "GET", "/v1/personas");
  const [builder] = PersonaSchema.array().parse(await listed.json());
  assert.ok(builder);
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/personas",
    JSON.stringify({
      name: "Reviewer",
      harness: "ClaudeCode",
      secretSetId: builder.secretSetId,
      connectorIds: [],
      files: [],
    }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const reviewer = PersonaSchema.parse(await created.json());

  await world.holdsAgentCredentials();
  const host = await world.hostOnline("host-1");
  const box = Number(
    world.tenantSql().exec("SELECT box_memory_mib FROM personas WHERE persona_id = ?", builder.personaId).one()
      .box_memory_mib,
  );
  host.report({ memoryBudgetMib: box });
  await world.settle();
  const start = async (personaId: string, prompt: string) => {
    const started = await world.fetch(
      world.owner,
      "POST",
      "/v1/sessions",
      JSON.stringify({ personaId, repository: "https://github.com/acme/app", model: "opus", prompt, tags: [] }),
    );
    assert.equal(started.status, 200, await started.clone().text());
    return StartedSessionSchema.parse(await started.json()).session;
  };
  const placed = await start(builder.personaId, "built");
  assert.equal(host.takeOffer().sessionId, placed.sessionId);
  const queued = await start(reviewer.personaId, "reviewed");
  assert.equal(queued.state, "Queued");

  for (const [persona, expected] of [
    [builder, placed],
    [reviewer, queued],
  ] as const) {
    const byRest = await world.fetch(world.owner, "GET", `/v1/sessions?limit=50&personaId=${persona.personaId}`);
    assert.equal(byRest.status, 200, await byRest.clone().text());
    assert.deepEqual(
      SessionPageSchema.parse(await byRest.json()).items.map(({ sessionId }) => sessionId),
      [expected.sessionId],
    );
    const byTool = await tool(world, world.owner, "tumpel_session_list", { limit: 50, personaId: persona.personaId });
    assert.ok(byTool.ok, byTool.text);
    assert.deepEqual(
      SessionPageSchema.parse(JSON.parse(byTool.text)).items.map(({ sessionId }) => sessionId),
      [expected.sessionId],
    );
  }
});
