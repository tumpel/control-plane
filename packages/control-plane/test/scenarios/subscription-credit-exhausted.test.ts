import assert from "node:assert/strict";
import { test } from "node:test";
import { World } from "./harness/world.ts";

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
  assert.equal(paused.deliveryFailuresInARow, 0);
  assert.equal(host.received("TurnOffer").length, 0);
});

test("a manual foreman turn that fails CreditExhausted cancels the delivery queued behind it", async (t) => {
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

  await world.sendTurn(foreman.sessionId, "check the board");
  const manual = host.takeOffer();
  assert.equal(manual.sessionId, foreman.sessionId);
  await host.claims(manual);

  const crew = await world.startSession({ prompt: "build part one", tags: ["crew:epic"] });
  const crewTurn = host.takeOffer();
  assert.equal(crewTurn.sessionId, crew.sessionId);
  await host.claims(crewTurn);
  await host.finishes(crewTurn);
  assert.equal(host.received("TurnOffer").length, 0);
  const [queued] = world
    .tenantSql()
    .exec<{ turn_id: string }>(
      "SELECT turn_id FROM subscription_turns WHERE subscription_id = ?",
      subscription.subscriptionId,
    )
    .toArray();
  assert.ok(queued);

  await host.says({
    type: "TurnFailed",
    turnId: manual.turnId,
    reason: "CreditExhausted",
    detail: "the provider account ran out of credit: Credit balance is too low",
    failedAt: new Date(Date.now()).toISOString(),
  });
  await host.answersSnapshot(foreman.sessionId);

  const paused = await world.subscription(subscription.subscriptionId);
  assert.deepEqual(paused.state === "Paused" && paused.reason, { kind: "CreditExhausted", turnId: manual.turnId });
  const cancelled = await world.turn(queued.turn_id);
  assert.equal(cancelled.state, "Failed");
  assert.equal(cancelled.state === "Failed" && cancelled.reason, "Cancelled");
  assert.equal(host.received("TurnOffer").length, 0);
});
