import assert from "node:assert/strict";
import { test } from "node:test";
import { TenantEventSchema } from "@tumpel/schemas";
import type { TurnOffer, World } from "./harness/world.ts";
import { startBox } from "./signal-fixtures.ts";
import { foremanIdle, statusTrigger, tool } from "./trigger-fixtures.ts";

type Foreman = Awaited<ReturnType<typeof foremanIdle>>;

const subscribe = (world: World, foreman: Foreman["foreman"]) =>
  world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["SessionIdle"],
    crewTags: ["crew:x"],
  });

const deliveredEvents = (offer: TurnOffer) =>
  offer.prompt
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => TenantEventSchema.parse(JSON.parse(line)));

test("a subscribed foreman that ends its turn with nothing to wake it gets its SessionIdle event at once", async (t) => {
  const { world, host, foreman } = await foremanIdle(t);
  await subscribe(world, foreman);
  await host.finishes(foreman.offer);
  await world.settle();
  const offer = host.takeOffer();
  assert.equal(offer.sessionId, foreman.session.sessionId);
  const events = deliveredEvents(offer);
  assert.deepEqual(
    events.map((event) => event.event),
    ["SessionIdle"],
  );
  const [idle] = events;
  assert.ok(idle !== undefined && idle.event === "SessionIdle");
  assert.equal(idle.sessionId, foreman.session.sessionId);
  assert.equal(idle.turnId, foreman.offer.turnId);
});

test("no event when a crew turn is in flight", async (t) => {
  const { world, host, personaId, foreman } = await foremanIdle(t);
  await subscribe(world, foreman);
  await startBox(world, host, personaId, "build the change", "Warm", ["crew:x"]);
  await host.finishes(foreman.offer);
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
});

test("no event when an armed trigger targets the session", async (t) => {
  const { world, host, personaId, foreman, token } = await foremanIdle(t);
  await subscribe(world, foreman);
  const created = await tool(
    world,
    token,
    "tumpel_trigger_create",
    statusTrigger("wake-pr", personaId, foreman.session.sessionId),
  );
  assert.ok(created.ok, created.text);
  await host.finishes(foreman.offer);
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
});
