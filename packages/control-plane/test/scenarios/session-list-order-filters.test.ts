import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, SecretSetSchema, SessionSchema, StartedSessionSchema } from "@tumpel/schemas";
import { z } from "zod";
import { newId } from "../../src/id.ts";
import { World } from "./harness/world.ts";

const START = { repository: "https://github.com/acme/app", model: "opus" };

const list = async (world: World, query: string): Promise<string[]> => {
  const response = await world.fetch(world.owner, "GET", `/v1/sessions?${query}`);
  assert.equal(response.status, 200, `${query}: ${await response.clone().text()}`);
  return SessionSchema.array()
    .parse(await response.json())
    .map((session) => session.sessionId);
};

const mcpList = async (world: World, args: Record<string, unknown>): Promise<string[]> => {
  const response = await world.fetch(
    world.owner,
    "POST",
    "/mcp",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "tumpel_session_list", arguments: args },
    }),
  );
  assert.equal(response.status, 200);
  const body = z
    .object({
      result: z.object({ content: z.array(z.object({ text: z.string() })), isError: z.optional(z.boolean()) }),
    })
    .parse(await response.json());
  assert.equal(body.result.isError, undefined, body.result.content[0]?.text);
  return SessionSchema.array()
    .parse(JSON.parse(body.result.content[0]?.text ?? "[]"))
    .map((session) => session.sessionId);
};

test("sessions.list pages the most recently updated first by default with a cursor in that order, and the filters apply server side in both orders", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.hostOnline("host-1");

  const first = await world.startSession({ prompt: "one", tags: ["alpha"] });
  await world.tick(1);
  const second = await world.startSession({ prompt: "two", tags: ["beta"] });
  await world.tick(1);
  const third = await world.startSession({ prompt: "three", tags: ["alpha", "beta"] });
  await world.tick(1);
  const ids = [first.sessionId, second.sessionId, third.sessionId];

  const patchTags = async (sessionId: string, add: string[]): Promise<void> => {
    const response = await world.fetch(world.owner, "PATCH", `/v1/sessions/${sessionId}/tags`, JSON.stringify({ add }));
    assert.equal(response.status, 200, await response.clone().text());
  };
  await patchTags(first.sessionId, ["gamma"]);
  await world.tick(1);

  assert.deepEqual(
    await list(world, "limit=50&order=CreatedAscending"),
    ids,
    "CreatedAscending lists the oldest started first",
  );
  assert.deepEqual(
    await list(world, "limit=50"),
    [first.sessionId, third.sessionId, second.sessionId],
    "the default lists the session updated most recently first, not the newest created",
  );
  assert.deepEqual(await list(world, "limit=2"), [first.sessionId, third.sessionId]);
  assert.deepEqual(await list(world, "limit=2&order=CreatedAscending"), ids.slice(0, 2));
  assert.deepEqual(
    await list(
      world,
      `limit=2&order=CreatedAscending&after=${encodeURIComponent(`${second.createdAt}:${second.sessionId}`)}`,
    ),
    [third.sessionId],
    "the CreatedAscending cursor carries its sort key too",
  );

  const boundary = await world.session(third.sessionId);
  const cursor = `${boundary.updatedAt}:${third.sessionId}`;
  await patchTags(third.sessionId, ["gamma"]);
  await world.tick(1);
  assert.deepEqual(
    await list(world, `limit=2&after=${encodeURIComponent(cursor)}`),
    [second.sessionId],
    "the cursor keeps the page boundary from the first response when the boundary session is updated before the next page",
  );
  assert.deepEqual(await mcpList(world, { limit: 50 }), [third.sessionId, first.sessionId, second.sessionId]);

  const badOrder = await world.fetch(world.owner, "GET", "/v1/sessions?limit=50&order=Sideways");
  assert.equal(badOrder.status, 400);

  const defaultPersona = PersonaSchema.array()
    .parse(await (await world.fetch(world.owner, "GET", "/v1/personas")).json())
    .map((persona) => persona.personaId)
    .at(0);
  assert.ok(defaultPersona);
  const set = SecretSetSchema.parse(
    await (
      await world.fetch(world.owner, "POST", "/v1/secret-sets", JSON.stringify({ name: "second set", secrets: [] }))
    ).json(),
  );
  const otherPersona = PersonaSchema.parse(
    await (
      await world.fetch(
        world.owner,
        "POST",
        "/v1/personas",
        JSON.stringify({
          name: "Second",
          harness: "ClaudeCode",
          secretSetId: set.secretSetId,
          connectorIds: [],
          files: [],
        }),
      )
    ).json(),
  );
  await world.tick(1);
  const fourthResponse = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({ ...START, personaId: otherPersona.personaId, prompt: "four" }),
  );
  assert.equal(fourthResponse.status, 200, await fourthResponse.clone().text());
  const fourth = StartedSessionSchema.parse(await fourthResponse.json()).session;

  assert.deepEqual(await list(world, `limit=50&order=CreatedAscending&personaId=${defaultPersona}`), ids);
  assert.deepEqual(await list(world, `limit=50&order=CreatedAscending&personaId=${otherPersona.personaId}`), [
    fourth.sessionId,
  ]);
  assert.deepEqual(await list(world, `limit=50&order=CreatedAscending&personaId=${newId()}`), []);
  assert.deepEqual(await list(world, `limit=50&personaId=${defaultPersona}`), [
    third.sessionId,
    first.sessionId,
    second.sessionId,
  ]);

  const iso = (session: { createdAt: number }) => new Date(session.createdAt).toISOString();
  assert.deepEqual(
    await list(world, `limit=50&order=CreatedAscending&startedAfter=${encodeURIComponent(iso(second))}`),
    [second.sessionId, third.sessionId, fourth.sessionId],
  );
  assert.deepEqual(
    await list(world, `limit=50&order=CreatedAscending&startedBefore=${encodeURIComponent(iso(second))}`),
    [first.sessionId, second.sessionId],
  );
  assert.deepEqual(
    await list(
      world,
      `limit=50&order=CreatedAscending&startedAfter=${encodeURIComponent(iso(first))}&startedBefore=${encodeURIComponent(iso(second))}`,
    ),
    [first.sessionId, second.sessionId],
    "the started range is inclusive on both ends",
  );
  const badTime = await world.fetch(world.owner, "GET", "/v1/sessions?limit=50&startedAfter=not-a-time");
  assert.equal(badTime.status, 400);

  const named = await world.session(third.sessionId);
  assert.ok(named.name);
  assert.deepEqual(
    await list(world, `limit=50&order=CreatedAscending&title=${encodeURIComponent(named.name.toUpperCase())}`),
    [third.sessionId],
    "the title search is case-insensitive",
  );
  assert.deepEqual(await list(world, `limit=50&title=${encodeURIComponent(named.name)}`), [third.sessionId]);
  assert.deepEqual(await list(world, "limit=50&order=CreatedAscending&title=no-such-title"), []);

  assert.deepEqual(await list(world, "limit=50&order=CreatedAscending&tag=alpha"), [first.sessionId, third.sessionId]);
  assert.deepEqual(await list(world, "limit=50&tag=alpha"), [third.sessionId, first.sessionId]);
  assert.deepEqual(await mcpList(world, { limit: 50, tag: ["alpha"] }), [third.sessionId, first.sessionId]);
});
