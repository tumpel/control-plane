import assert from "node:assert/strict";
import { test } from "node:test";
import { FailedTurnSchema, PersonaMetadataListSchema, ProblemSchema } from "@tumpel/schemas";
import { z } from "zod";
import { World } from "./harness/world.ts";

const DASHBOARD = "https://app.scenario.test";

const withFailingPersonaFile = async (world: World): Promise<string> => {
  const defaults = await world.fetch(world.owner, "GET", "/v2/personas");
  const [persona] = PersonaMetadataListSchema.parse(await defaults.json());
  assert.ok(persona);
  const patched = await world.fetch(
    world.owner,
    "POST",
    `/v1/personas/${persona.personaId}/file-patches`,
    JSON.stringify({
      kind: "Put",
      file: { source: "Inline", path: ".claude/CLAUDE.md", content: Buffer.from("Review.\n").toString("base64") },
    }),
  );
  assert.equal(patched.status, 200, await patched.text());
  world.store.failure = { operation: "get", prefix: `${world.owner.tenantId}/persona-files/` };
  return persona.personaId;
};

test("a persona list whose file get fails answers 503 StorageFailed with CORS", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await withFailingPersonaFile(world);

  const response = await world.request("/v1/personas", {
    headers: { authorization: `Bearer ${world.owner.token}`, origin: DASHBOARD },
  });

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("access-control-allow-origin"), DASHBOARD);
  assert.equal(response.headers.get("retry-after"), "30");
  assert.equal(ProblemSchema.parse(await response.json()).code, "StorageFailed");
});

test("a turn whose offer settings put fails answers Failed StorageFailed and is never offered", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "complete the first turn", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  world.store.failure = { operation: "put", prefix: `${world.owner.tenantId}/persona-files/` };

  const response = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "this offer cannot be prepared" }),
  );

  assert.equal(response.status, 200, await response.clone().text());
  const turn = FailedTurnSchema.parse(await response.json());
  assert.equal(turn.reason, "StorageFailed");
  world.store.failure = null;
  await host.beats();
  await host.beats();
  await host.beats();
  assert.equal(host.received("TurnOffer").length, 1);
  assert.equal(
    host.received("TurnOffer").some((offer) => "turnId" in offer && offer.turnId === turn.turnId),
    false,
  );
});

test("tumpel_persona_get over MCP answers a tool error that starts with StorageFailed", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const personaId = await withFailingPersonaFile(world);

  const response = await world.fetch(
    world.owner,
    "POST",
    "/mcp",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "tumpel_persona_get", arguments: { personaId } },
    }),
  );

  assert.equal(response.status, 200);
  const reply = z.object({
    result: z.object({ isError: z.literal(true), content: z.array(z.object({ text: z.string() })) }),
  });
  assert.match(reply.parse(await response.json()).result.content[0]?.text ?? "", /^StorageFailed/);
});
