import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, SessionSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";

test("a session list with personaId returns only the sessions of that persona, placed and queued", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const [defaultPersona] = PersonaSchema.array().parse(
    await (await world.fetch(world.owner, "GET", "/v1/personas")).json(),
  );
  assert.ok(defaultPersona !== undefined);
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/personas",
    JSON.stringify({
      name: "Reviewer",
      harness: "ClaudeCode",
      connectorIds: [],
      secretSetId: defaultPersona.secretSetId,
    }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const reviewer = PersonaSchema.parse(await created.json());

  const placedDefault = await world.startSession({ prompt: "placed default", tags: [] });
  const placedReviewer = await world.startSession({
    prompt: "placed reviewer",
    tags: [],
    personaId: reviewer.personaId,
  });
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await host.beats();
  const queuedDefault = await world.startSession({ prompt: "queued default", tags: [] });
  const queuedReviewer = await world.startSession({
    prompt: "queued reviewer",
    tags: [],
    personaId: reviewer.personaId,
  });
  assert.equal(queuedReviewer.state, "Queued");

  const listed = async (personaId: string) =>
    SessionSchema.array()
      .parse(await (await world.fetch(world.owner, "GET", `/v1/sessions?limit=50&personaId=${personaId}`)).json())
      .map(({ sessionId }) => sessionId)
      .toSorted();
  assert.deepEqual(await listed(reviewer.personaId), [placedReviewer.sessionId, queuedReviewer.sessionId].toSorted());
  assert.deepEqual(
    await listed(defaultPersona.personaId),
    [placedDefault.sessionId, queuedDefault.sessionId].toSorted(),
  );
});
