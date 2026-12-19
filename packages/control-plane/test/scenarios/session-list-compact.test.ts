import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionSummarySchema } from "@tumpel/list-schemas";
import { SessionSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";
import { tool } from "./trigger-fixtures.ts";

test("a compact session list drops the prompt and goal of each last turn, and the full list keeps them", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.hostOnline("host-1");
  const prompt = "a very long prompt";
  const session = await world.startSession({ prompt, tags: [] });
  await world.tick(1);
  const goal = "return the completed report";
  const { turnId } = await world.sendTurn(session.sessionId, prompt, goal);

  const full = await world.fetch(world.owner, "GET", "/v1/sessions?limit=50");
  assert.equal(full.status, 200, await full.clone().text());
  const [fullRow] = SessionSchema.array().parse(await full.json());
  assert.ok(fullRow);
  assert.equal(fullRow.sessionId, session.sessionId);
  assert.equal(fullRow.lastTurn.turnId, turnId);
  assert.equal(fullRow.lastTurn.prompt, prompt);
  assert.equal(fullRow.lastTurn.goal, goal);

  const summary = SessionSummarySchema.parse(fullRow);

  const compact = await world.fetch(world.owner, "GET", "/v1/sessions?limit=50&compact=true");
  assert.equal(compact.status, 200, await compact.clone().text());
  assert.deepEqual(await compact.json(), [summary]);

  const byTool = await tool(world, world.owner, "tumpel_session_list", { limit: 50, compact: true });
  assert.ok(byTool.ok, byTool.text);
  assert.deepEqual(JSON.parse(byTool.text), [summary]);
});
