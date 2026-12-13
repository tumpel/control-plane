import assert from "node:assert/strict";
import { test } from "node:test";
import { World } from "./harness/world.ts";

test("a crew turn that fails CreditExhausted pauses the foreman at once, and the resume delivers the waiting failure", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");

  const foreman = await world.startSession({ prompt: "plan the epic", tags: ["role:foreman"] });
  const enabled = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${foreman.personaId}`,
    JSON.stringify({ tumpelMcp: true }),
  );
  assert.equal(enabled.status, 200);
  const subscription = await world.subscribe(foreman, {
    prompt: "hand out the next step of the epic",
    goal: "the epic is merged",
    events: ["TurnFailed"],
    crewTags: ["crew:epic"],
  });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  await host.finishes(foremanTurn);

  const crew = await world.startSession({ prompt: "build part one", tags: ["crew:epic"] });
  const crewTurn = host.takeOffer();
  assert.equal(crewTurn.sessionId, crew.sessionId);
  await host.claims(crewTurn);
  await host.says({
    type: "TurnFailed",
    turnId: crewTurn.turnId,
    reason: "CreditExhausted",
    detail: "the provider account ran out of credit: Credit balance is too low",
    failedAt: new Date(Date.now()).toISOString(),
  });
  await host.answersSnapshot(crew.sessionId);

  const paused = await world.subscription(subscription.subscriptionId);
  assert.equal(paused.state, "Paused");
  assert.deepEqual(paused.state === "Paused" && paused.reason, { kind: "CreditExhausted", turnId: crewTurn.turnId });
  assert.equal(host.received("TurnOffer").length, 0);

  const resumed = await world.fetch(world.owner, "POST", `/v1/subscriptions/${subscription.subscriptionId}/resume`);
  assert.equal(resumed.status, 200, await resumed.clone().text());
  const delivery = host.takeOffer();
  assert.equal(delivery.sessionId, foreman.sessionId);
  assert.match(delivery.prompt, /"event":"TurnFailed"/);
  assert.match(delivery.prompt, new RegExp(`"turnId":"${crewTurn.turnId}"`));
  assert.equal(host.received("TurnOffer").length, 0);
});

test("a delivery turn that fails CreditExhausted pauses the foreman at once instead of queueing the next delivery", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");

  const foreman = await world.startSession({ prompt: "plan the epic", tags: ["role:foreman"] });
  const enabled = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${foreman.personaId}`,
    JSON.stringify({ tumpelMcp: true }),
  );
  assert.equal(enabled.status, 200);
  const subscription = await world.subscribe(foreman, {
    prompt: "hand out the next step of the epic",
    goal: "the epic is merged",
    events: ["TurnCompleted"],
    crewTags: ["crew:epic"],
  });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  await host.finishes(foremanTurn);

  const crew = await world.startSession({ prompt: "build part one", tags: ["crew:epic"] });
  const crewTurn = host.takeOffer();
  await host.claims(crewTurn);
  await host.finishes(crewTurn);
  const delivery = host.takeOffer();
  assert.equal(delivery.sessionId, foreman.sessionId);
  await world.sendTurn(crew.sessionId, "build part two");
  const second = host.takeOffer();
  await host.claims(second);
  await host.finishes(second);

  await host.claims(delivery);
  await host.says({
    type: "TurnFailed",
    turnId: delivery.turnId,
    reason: "CreditExhausted",
    detail: "the provider account ran out of credit: Credit balance is too low",
    failedAt: new Date(Date.now()).toISOString(),
  });
  await host.answersSnapshot(foreman.sessionId);

  const paused = await world.subscription(subscription.subscriptionId);
  assert.equal(paused.state, "Paused");
  assert.deepEqual(paused.state === "Paused" && paused.reason, { kind: "CreditExhausted", turnId: delivery.turnId });
  assert.equal(host.received("TurnOffer").length, 0);
});
