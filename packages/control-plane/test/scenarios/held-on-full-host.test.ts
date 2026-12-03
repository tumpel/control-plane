import assert from "node:assert/strict";
import { test } from "node:test";
import { TurnSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

test("a send to a stopped session on a full host waits Offered and runs once a box frees", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);
  assert.equal((await world.session(session.sessionId)).state, "Stopped");
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();

  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "continue work" }),
  );
  assert.equal(sent.status, 200, await sent.clone().text());
  const turn = TurnSchema.parse(await sent.json());
  assert.equal(turn.state, "Offered");
  await world.passes(60_000);
  assert.equal(host.holds("TurnOffer"), false);
  assert.equal((await world.session(session.sessionId)).state, "Stopped");

  host.report({ memoryHeldMib: 0 });
  await world.settle();
  const offer = host.takeOffer();
  assert.equal(offer.turnId, turn.turnId);
  assert.notEqual(offer.boxId, first.boxId);
  await host.claims(offer);
  await host.finishes(offer);
  const read = await world.fetch(world.owner, "GET", `/v1/turns/${turn.turnId}`);
  assert.equal(TurnSchema.parse(await read.json()).state, "Completed");
});

test("a delivery to a stopped subscriber on a full host waits without counting a failure and runs once a box frees", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await startBox(world, host, personaId, "plan the epic", "Auto");
  const subscription = await world.subscribe(foreman.session, {
    prompt: "hand out the next step of the epic",
    goal: "the epic is merged",
    events: ["TurnCompleted"],
    crewTags: ["crew:epic"],
  });
  await host.finishes(foreman.offer);
  const crew = await startBox(world, host, personaId, "build part one", "Warm", ["crew:epic"]);
  await host.dropsIdleBox(foreman.offer);
  assert.equal((await world.session(foreman.session.sessionId)).state, "Stopped");
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();

  await host.finishes(crew.offer);
  await world.passes(60_000);
  assert.equal(host.holds("TurnOffer"), false);
  const waiting = await world.subscription(subscription.subscriptionId);
  assert.equal(waiting.state, "Active");
  assert.equal(waiting.deliveryFailuresInARow, 0);

  host.report({ memoryHeldMib: 0 });
  await world.settle();
  const delivery = host.takeOffer();
  assert.equal(delivery.sessionId, foreman.session.sessionId);
  assert.match(delivery.prompt, new RegExp(`"sessionId":"${crew.session.sessionId}"`));
  await host.claims(delivery);
  await host.finishes(delivery);
  const delivered = await world.subscription(subscription.subscriptionId);
  assert.equal(delivered.state, "Active");
  assert.equal(delivered.deliveryFailuresInARow, 0);
});
