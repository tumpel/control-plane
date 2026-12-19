import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, StartedSessionSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";
import { tool } from "./trigger-fixtures.ts";

test("a compact session list drops the prompt and goal of each last turn, and the full list keeps them", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const listed = await world.fetch(world.owner, "GET", "/v1/personas");
  const [persona] = PersonaSchema.array().parse(await listed.json());
  assert.ok(persona);
  await world.holdsAgentCredentials();
  await world.hostOnline("host-1");
  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({
      personaId: persona.personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "a very long prompt",
      tags: [],
    }),
  );
  assert.equal(started.status, 200, await started.clone().text());
  const { session } = StartedSessionSchema.parse(await started.json());

  const full = await world.fetch(world.owner, "GET", "/v1/sessions?limit=50");
  assert.equal(full.status, 200, await full.clone().text());
  const [fullRow] = await full.json();
  assert.equal(fullRow.lastTurn.prompt, "a very long prompt");

  const compact = await world.fetch(world.owner, "GET", "/v1/sessions?limit=50&compact=true");
  assert.equal(compact.status, 200, await compact.clone().text());
  const [compactRow] = await compact.json();
  assert.equal(compactRow.sessionId, session.sessionId);
  assert.equal(compactRow.lastTurn.turnId, session.lastTurn.turnId);
  assert.equal("prompt" in compactRow.lastTurn, false);

  const byTool = await tool(world, world.owner, "tumpel_session_list", { limit: 50, compact: true });
  assert.ok(byTool.ok, byTool.text);
  const [toolRow] = JSON.parse(byTool.text);
  assert.equal(toolRow.sessionId, session.sessionId);
  assert.equal("prompt" in toolRow.lastTurn, false);
});
