import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionSchema } from "@tumpel/schemas";
import { SessionSummarySchema } from "@tumpel/session-list-schemas";
import { World } from "./harness/world.ts";
import { tool } from "./trigger-fixtures.ts";

test("REST and MCP list the last turn without its prompt or goal", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.hostOnline("host-1");
  const prompt = "a very long prompt";
  const session = await world.startSession({ prompt, tags: [] });
  await world.tick(1);
  const goal = "return the completed report";
  const { turnId } = await world.sendTurn(session.sessionId, prompt, goal);

  const detail = await world.fetch(world.owner, "GET", `/v1/sessions/${session.sessionId}`);
  assert.equal(detail.status, 200);
  const full = SessionSchema.parse(await detail.json());
  assert.equal(full.lastTurn.turnId, turnId);
  assert.equal(full.lastTurn.prompt, prompt);
  assert.equal(full.lastTurn.goal, goal);
  const page = { items: [SessionSummarySchema.parse(full)], nextCursor: null, total: 1 };

  const rest = await world.fetch(world.owner, "GET", "/v1/sessions?limit=1");
  assert.equal(rest.status, 200, await rest.clone().text());
  assert.deepEqual(await rest.json(), page);

  const byTool = await tool(world, world.owner, "tumpel_session_list", { limit: 1 });
  assert.ok(byTool.ok, byTool.text);
  assert.deepEqual(JSON.parse(byTool.text), page);
});
