import assert from "node:assert/strict";
import { test } from "node:test";
import { FailedTurnSchema, PersonaMetadataListSchema, ProblemSchema } from "@tumpel/schemas";
import { z } from "zod";
import { CHANNEL_PROTOCOL_NEWEST } from "../../src/channel/protocol.ts";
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
  assert.equal(host.holds("TurnOffer"), false);
});

test("a warm box whose replayed offer meets a storage failure is welcomed and its turn fails StorageFailed", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  const session = await world.startSession({ prompt: "finish and stay warm", tags: [], boxRetention: "Warm" });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "replayed after a reconnect" }),
  );
  const offer = host.takeOffer();
  world.store.failure = { operation: "put", prefix: `${world.owner.tenantId}/persona-files/` };
  const carried = host.carried();

  const back = await world.reconnect(host, { carried: { ...carried, received: carried.received - 1 } });

  await world.until("the reconnected host is welcomed", () => back.isWelcomed(), Boolean);
  const failed = await world.until(
    `turn ${offer.turnId} failing`,
    () => world.turn(offer.turnId),
    (turn) => turn.state === "Failed",
  );
  assert.equal(FailedTurnSchema.parse(failed).reason, "StorageFailed");
  assert.deepEqual(back.take("TurnWithdrawn"), { type: "TurnWithdrawn", turnId: offer.turnId });
});

test("a replayed offer for the box BoxGone left is withdrawn, and the offer on the turn's new box stands", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  const session = await world.startSession({ prompt: "finish and stay warm", tags: [], boxRetention: "Warm" });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "requeued onto a new box" }),
  );
  const old = host.takeOffer();
  const carried = host.carried();
  const unheard = { ...carried, received: carried.received - 1, sent: carried.sent + 1 };
  const boxGone = { type: "BoxGone", sessionId: old.sessionId, boxId: old.boxId };
  host.raw({ type: "Frame", seq: unheard.sent, ack: unheard.received, message: boxGone });
  const [requeued] = await world.until(
    "the turn offered on a new box",
    () => host.received("TurnOffer"),
    (offers) => offers.length > 0,
  );
  assert.ok(requeued !== undefined && "boxId" in requeued && requeued.boxId !== old.boxId);
  host.take("TurnOffer");

  const back = await world.reconnect(host, { carried: unheard });

  await world.until("the reconnected host is welcomed", () => back.isWelcomed(), Boolean);
  await world.settle();
  assert.deepEqual(back.received("TurnWithdrawn"), [{ type: "TurnWithdrawn", turnId: old.turnId }]);
  assert.deepEqual(
    back.received("TurnOffer").map((offer) => ("boxId" in offer ? offer.boxId : null)),
    [requeued.boxId],
  );
  assert.equal((await world.turn(old.turnId)).state, "Offered");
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
