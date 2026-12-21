import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PersonaSchema,
  PersonaSummarySchema,
  SecretSetSchema,
  SessionPageSchema,
  StartedSessionSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { newId } from "../../src/id.ts";
import { listItems } from "../listed.ts";
import { World } from "./harness/world.ts";
import { tool } from "./trigger-fixtures.ts";

const START = { repository: "https://github.com/acme/app", model: "opus" };

const listPage = async (world: World, query: string): Promise<z.infer<typeof SessionPageSchema>> => {
  const response = await world.fetch(world.owner, "GET", `/v1/sessions?${query}`);
  assert.equal(response.status, 200, `${query}: ${await response.clone().text()}`);
  return SessionPageSchema.parse(await response.json());
};

const list = async (world: World, query: string): Promise<string[]> =>
  (await listPage(world, query)).items.map((session) => session.sessionId);

const mcpPage = async (world: World, args: Record<string, unknown>): Promise<z.infer<typeof SessionPageSchema>> => {
  const result = await tool(world, world.owner, "tumpel_session_list", args);
  assert.ok(result.ok, result.text);
  return SessionPageSchema.parse(JSON.parse(result.text));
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
  const firstPage = await listPage(world, "limit=2");
  assert.deepEqual(
    firstPage.items.map(({ sessionId }) => sessionId),
    [first.sessionId, third.sessionId],
  );
  assert.deepEqual(await mcpPage(world, { limit: 2 }), firstPage);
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
  const cursor = firstPage.nextCursor;
  assert.equal(cursor, `${boundary.updatedAt}:${third.sessionId}`);
  await patchTags(third.sessionId, ["gamma"]);
  await world.tick(1);
  assert.deepEqual(
    await list(world, `limit=2&after=${encodeURIComponent(cursor)}`),
    [second.sessionId],
    "the cursor keeps the page boundary from the first response when the boundary session is updated before the next page",
  );
  assert.equal((await listPage(world, "limit=3")).nextCursor, null);
  const following = await mcpPage(world, { limit: 2, after: cursor });
  assert.deepEqual(
    following.items.map(({ sessionId }) => sessionId),
    [second.sessionId],
  );
  assert.equal(following.nextCursor, null);

  const badOrder = await world.fetch(world.owner, "GET", "/v1/sessions?limit=50&order=Sideways");
  assert.equal(badOrder.status, 400);

  const defaultPersona = listItems(PersonaSummarySchema)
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
  const empty = await listPage(world, `limit=50&order=CreatedAscending&personaId=${newId()}`);
  assert.deepEqual(empty, { items: [], nextCursor: null, total: 0 });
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
  assert.deepEqual(await list(world, `limit=50&search=${encodeURIComponent(named.name)}`), [third.sessionId]);
  assert.deepEqual(await list(world, "limit=50&harness=Codex"), []);

  const names = await Promise.all([...ids, fourth.sessionId].map((id) => world.session(id)));
  const byName = names.toSorted((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
  const namePage = await listPage(world, "limit=2&order=NameAscending");
  assert.deepEqual(
    namePage.items.map(({ sessionId }) => sessionId),
    byName.slice(0, 2).map(({ sessionId }) => sessionId),
  );
  assert.ok(namePage.nextCursor);
  assert.deepEqual(
    await list(world, `limit=2&order=NameAscending&after=${encodeURIComponent(namePage.nextCursor)}`),
    byName.slice(2).map(({ sessionId }) => sessionId),
  );

  assert.deepEqual(await list(world, "limit=50&order=CreatedAscending&tag=alpha"), [first.sessionId, third.sessionId]);
  assert.deepEqual(await list(world, "limit=50&tag=alpha"), [third.sessionId, first.sessionId]);
  const tagged = await mcpPage(world, { limit: 1, tag: ["alpha"] });
  assert.deepEqual(
    tagged.items.map(({ sessionId }) => sessionId),
    [third.sessionId],
  );
  assert.equal(tagged.total, 2);
  assert.ok(tagged.nextCursor);
  const nextTagged = await listPage(world, `limit=1&tag=alpha&after=${encodeURIComponent(tagged.nextCursor)}`);
  assert.deepEqual(
    nextTagged.items.map(({ sessionId }) => sessionId),
    [first.sessionId],
  );
  assert.equal(nextTagged.total, 2);
  assert.equal(nextTagged.nextCursor, null);
});

test("sessions.list continues after the cursor session is archived or deleted", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");

  const older = await world.startSession({ prompt: "older", tags: [] });
  const olderOffer = host.takeOffer();
  await host.claims(olderOffer);
  await host.finishes(olderOffer);
  await world.tick(1);
  const boundary = await world.startSession({ prompt: "boundary", tags: [] });
  const boundaryOffer = host.takeOffer();
  await host.claims(boundaryOffer);
  await host.finishes(boundaryOffer);
  await world.tick(1);

  const query = "limit=1&state=Idle";
  const first = await listPage(world, query);
  assert.deepEqual(
    first.items.map(({ sessionId }) => sessionId),
    [boundary.sessionId],
  );
  assert.ok(first.nextCursor);
  const next = `${query}&after=${encodeURIComponent(first.nextCursor)}`;

  const path = `/v1/sessions/${boundary.sessionId}`;
  const archived = await world.fetch(world.owner, "POST", `${path}/archive`);
  assert.equal(archived.status, 200, await archived.clone().text());
  const afterArchive = await listPage(world, next);
  assert.deepEqual(
    afterArchive.items.map(({ sessionId }) => sessionId),
    [older.sessionId],
  );
  assert.equal(afterArchive.nextCursor, null);

  const deleted = await world.fetch(world.owner, "DELETE", path);
  assert.equal(deleted.status, 204, await deleted.clone().text());
  assert.deepEqual(await listPage(world, next), afterArchive);
});
