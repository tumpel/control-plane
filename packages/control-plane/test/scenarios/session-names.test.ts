import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { ProblemSchema, SessionSchema } from "@tumpel/schemas";
import { z } from "zod";
import { newId } from "../../src/id.ts";
import { SESSION_NAME_ADJECTIVES, SESSION_NAME_ANIMALS } from "../../src/session-names.ts";
import { World } from "./harness/world.ts";

const read = async (world: World, reference: string) =>
  world.fetch(world.owner, "GET", `/v1/sessions/${encodeURIComponent(reference)}`);

const drawing = (t: TestContext, picks: number[]) => {
  const getRandomValues = crypto.getRandomValues.bind(crypto);
  t.mock.method(crypto, "getRandomValues", <T extends ArrayBufferView>(array: T): T => {
    if (!(array instanceof Uint32Array) || array.length !== 1 || picks.length === 0) return getRandomValues(array);
    array[0] = picks.shift() ?? 0;
    return array;
  });
};

test("each started session gets a distinct two-word name that it is read back by, in any case, over REST and MCP", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const started = [];
  for (const prompt of ["one", "two", "three"]) {
    started.push(await world.startSession({ prompt, tags: [] }));
    await host.claims(host.takeOffer());
  }
  const names = started.map(({ name }) => name);
  assert.equal(new Set(names).size, 3);
  for (const name of names) assert.match(name ?? "", /^[a-z]+ [a-z]+$/);
  const [first] = started;
  assert.ok(first?.name);

  const byUuid = await read(world, first.sessionId);
  assert.equal(byUuid.status, 200);
  assert.equal(SessionSchema.parse(await byUuid.json()).name, first.name);
  const shouted = await read(world, first.name.toUpperCase());
  assert.equal(shouted.status, 200);
  assert.equal(SessionSchema.parse(await shouted.json()).sessionId, first.sessionId);
  const turns = await world.fetch(world.owner, "GET", `/v1/sessions/${encodeURIComponent(first.name)}/turns`);
  assert.equal(turns.status, 200);

  const mcp = await world.fetch(
    world.owner,
    "POST",
    "/mcp",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "tumpel_session_get", arguments: { sessionId: first.name } },
    }),
  );
  const reply = z.object({ result: z.object({ content: z.array(z.object({ text: z.string() })) }) });
  const text = reply.parse(await mcp.json()).result.content[0]?.text ?? "";
  assert.equal(SessionSchema.parse(JSON.parse(text)).sessionId, first.sessionId);
});

test("a session reference that is neither a UUID nor a two-word name is refused 400, and one that matches no session 404", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  for (const reference of ["wise-owl", "wise  owl", "wise owl3", "wise owl owl", "b7b0a2d1-e289-4871"]) {
    const answer = await read(world, reference);
    assert.equal(answer.status, 400, reference);
    assert.equal(ProblemSchema.parse(await answer.json()).code, "InvalidRequest");
  }
  for (const reference of ["wise owl", newId()]) {
    const answer = await read(world, reference);
    assert.equal(answer.status, 404, reference);
    assert.equal(ProblemSchema.parse(await answer.json()).code, "NotFound");
  }
});

test("a session path with a malformed percent escape or a reference over 64 characters is refused 400 with a fixed detail", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const overlong = `${"a".repeat(40)}%20${"b".repeat(40)}`;
  for (const [segment, detail] of [
    ["%E0%A4%A", "the session reference in the path is not valid percent-encoding"],
    ["wise%zzowl", "the session reference in the path is not valid percent-encoding"],
    [overlong, "the session reference in the path is longer than 64 characters"],
    [`${overlong}${"c".repeat(2000)}`, "the session reference in the path is longer than 64 characters"],
  ]) {
    const answer = await world.fetch(world.owner, "GET", `/v1/sessions/${segment}/turns`);
    assert.equal(answer.status, 400, segment);
    const problem = ProblemSchema.parse(await answer.json());
    assert.deepEqual([problem.code, problem.detail], ["InvalidRequest", detail]);
  }
});

test("a session name behind a byte order mark is refused 400 and does not reach the session with that name", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "hold a name", tags: [] });
  assert.ok(session.name);

  const answer = await world.fetch(
    world.owner,
    "GET",
    `/v1/sessions/%EF%BB%BF${encodeURIComponent(session.name)}/turns`,
  );

  assert.equal(answer.status, 400);
  const problem = ProblemSchema.parse(await answer.json());
  assert.deepEqual(
    [problem.code, problem.detail],
    [
      "InvalidRequest",
      "the session reference in the path is neither a session id nor a session name of two words of letters joined by one space",
    ],
  );
});

test("a start whose drawn name a session holds draws again, an archive frees the name, and ten taken draws start the session unnamed", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const taken = `${SESSION_NAME_ADJECTIVES[0]} ${SESSION_NAME_ANIMALS[0]}`;
  const next = `${SESSION_NAME_ADJECTIVES[1]} ${SESSION_NAME_ANIMALS[0]}`;

  drawing(t, [0, 0]);
  const holder = await world.startSession({ prompt: "hold the name", tags: [] });
  assert.equal(holder.name, taken);
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.finishes(offer);

  drawing(t, [0, 0, 1, 0]);
  const second = await world.startSession({ prompt: "draw again", tags: [] });
  assert.equal(second.name, next);
  await host.claims(host.takeOffer());

  drawing(
    t,
    Array.from({ length: 20 }, () => 0),
  );
  const unnamed = await world.startSession({ prompt: "no name left", tags: [] });
  assert.equal(unnamed.name, undefined);
  const byId = await read(world, unnamed.sessionId);
  assert.equal(byId.status, 200);
  const unnamedRead = SessionSchema.parse(await byId.json());
  assert.deepEqual([unnamedRead.sessionId, unnamedRead.name], [unnamed.sessionId, undefined]);

  const archived = await world.fetch(world.owner, "POST", `/v1/sessions/${holder.sessionId}/archive`);
  assert.equal(archived.status, 200, await archived.clone().text());
  assert.equal(SessionSchema.parse(await archived.json()).name, undefined);
  assert.equal((await read(world, taken)).status, 404);
  drawing(t, [0, 0]);
  const reused = await world.startSession({ prompt: "take the freed name", tags: [] });
  assert.equal(reused.name, taken);
  const byName = await read(world, taken);
  assert.equal(SessionSchema.parse(await byName.json()).sessionId, reused.sessionId);
});
