import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, PersonaSummarySchema, SessionPageSchema, StartedSessionSchema } from "@tumpel/schemas";
import { listItems } from "../listed.ts";
import { World } from "./harness/world.ts";
import { tool } from "./trigger-fixtures.ts";

test("session list keeps only the sessions of one persona, placed and queued alike", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const listed = await world.fetch(world.owner, "GET", "/v1/personas");
  const [builder] = listItems(PersonaSummarySchema).parse(await listed.json());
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
  await world.tick(1);
  const queued = await start(reviewer.personaId, "reviewed");
  assert.equal(queued.state, "Queued");

  for (const [persona, expected] of [
    [builder, placed],
    [reviewer, queued],
  ] as const) {
    const byRest = await world.fetch(world.owner, "GET", `/v1/sessions?limit=50&personaId=${persona.personaId}`);
    assert.equal(byRest.status, 200, await byRest.clone().text());
    const page = SessionPageSchema.parse(await byRest.json());
    assert.deepEqual(
      page.items.map(({ sessionId }) => sessionId),
      [expected.sessionId],
    );
    assert.equal(page.total, 1);
    const byTool = await tool(world, world.owner, "tumpel_session_list", { limit: 50, personaId: persona.personaId });
    assert.ok(byTool.ok, byTool.text);
    assert.deepEqual(SessionPageSchema.parse(JSON.parse(byTool.text)), page);
  }

  const first = await world.fetch(world.owner, "GET", "/v1/sessions?limit=1&order=CreatedAscending");
  assert.equal(first.status, 200);
  const firstPage = SessionPageSchema.parse(await first.json());
  assert.deepEqual(
    firstPage.items.map(({ sessionId }) => sessionId),
    [placed.sessionId],
  );
  assert.equal(firstPage.total, 2);
  assert.ok(firstPage.nextCursor);
  const last = await tool(world, world.owner, "tumpel_session_list", {
    limit: 1,
    order: "CreatedAscending",
    after: firstPage.nextCursor,
  });
  assert.ok(last.ok, last.text);
  const lastPage = SessionPageSchema.parse(JSON.parse(last.text));
  assert.deepEqual(
    lastPage.items.map(({ sessionId }) => sessionId),
    [queued.sessionId],
  );
  assert.equal(lastPage.total, 2);
  assert.equal(lastPage.nextCursor, null);
});
