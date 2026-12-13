import assert from "node:assert/strict";
import { test } from "node:test";
import { World } from "./harness/world.ts";

const HOUR = 60 * 60_000;

test("a foreman pauses CrewFailing only after the limit of crew failures in a row, and a crew success resets the count", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");

  const foreman = await world.startSession({
    prompt: "plan the epic",
    tags: ["role:foreman"],
  });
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
    events: ["SessionFailed"],
    crewTags: ["crew:epic"],
  });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  await host.finishes(foremanTurn);

  const crew = await world.startSession({
    prompt: "build part one",
    tags: ["crew:epic"],
  });
  let crewTurn = host.takeOffer();
  assert.equal(crewTurn.sessionId, crew.sessionId);
  const fails = async (
    reason: "HarnessReportedError" | "PlanLimitReached" | "PoolExhausted" = "HarnessReportedError",
  ): Promise<void> => {
    await host.claims(crewTurn);
    await host.says({
      type: "TurnFailed",
      turnId: crewTurn.turnId,
      reason,
      detail: "workspace routing discovery timed out",
      failedAt: new Date(Date.now()).toISOString(),
    });
    await host.answersSnapshot(crew.sessionId);
    await world.sendTurn(crew.sessionId, "try again");
    crewTurn = host.takeOffer();
  };
  const read = async (): Promise<[string, number]> => {
    const read = await world.subscription(subscription.subscriptionId);
    return [read.state, read.crewFailuresInARow];
  };

  for (let failure = 1; failure <= 9; failure++) await fails();
  assert.deepEqual(await read(), ["Active", 9]);
  await fails("PlanLimitReached");
  await fails("PoolExhausted");
  assert.deepEqual(await read(), ["Active", 9]);

  await host.claims(crewTurn);
  await host.finishes(crewTurn);
  assert.deepEqual(await read(), ["Active", 0]);
  await world.sendTurn(crew.sessionId, "build part two");
  crewTurn = host.takeOffer();

  for (let failure = 1; failure <= 9; failure++) await fails();
  assert.deepEqual(await read(), ["Active", 9]);
  await fails();
  const paused = await world.subscription(subscription.subscriptionId);
  assert.equal(paused.state, "Paused");
  assert.deepEqual(paused.state === "Paused" && paused.reason, {
    kind: "CrewFailing",
  });
  assert.equal(paused.crewFailuresInARow, 10);
});

test("a foreman pauses DeliveryFailed only after the limit of delivery failures in a row, and a delivered turn resets the count", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");

  const foreman = await world.startSession({
    prompt: "plan the epic",
    tags: ["role:foreman"],
  });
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

  const crew = await world.startSession({
    prompt: "build part one",
    tags: ["crew:epic"],
  });
  const crewCompletes = async (prompt: string | null): Promise<void> => {
    if (prompt !== null) await world.sendTurn(crew.sessionId, prompt);
    const crewTurn = host.takeOffer();
    assert.equal(crewTurn.sessionId, crew.sessionId);
    await host.claims(crewTurn);
    await host.finishes(crewTurn);
  };
  const deliveryFails = async (): Promise<void> => {
    const delivery = host.takeOffer();
    assert.equal(delivery.sessionId, foreman.sessionId);
    await host.claims(delivery);
    await host.says({
      type: "TurnFailed",
      turnId: delivery.turnId,
      reason: "HarnessReportedError",
      detail: "workspace routing discovery timed out",
      failedAt: new Date(Date.now()).toISOString(),
    });
  };
  const read = async (): Promise<[string, number]> => {
    const read = await world.subscription(subscription.subscriptionId);
    return [read.state, read.deliveryFailuresInARow];
  };

  await crewCompletes(null);
  const delivery = host.takeOffer();
  assert.equal(delivery.sessionId, foreman.sessionId);
  await host.claims(delivery);
  await host.finishes(delivery);
  await crewCompletes("build part two");
  for (let failure = 1; failure <= 2; failure++) await deliveryFails();
  assert.deepEqual(await read(), ["Active", 2]);

  const cursor = (): number =>
    Number(
      world
        .tenantSql()
        .exec("SELECT cursor_event_id FROM subscriptions WHERE subscription_id = ?", subscription.subscriptionId)
        .one().cursor_event_id,
    );
  const full = host.takeOffer();
  assert.equal(full.sessionId, foreman.sessionId);
  await host.claims(full);
  await host.says({
    type: "TurnFailed",
    turnId: full.turnId,
    reason: "PoolExhausted",
    detail: "all 8 TAP devices of this host are held by boxes",
    failedAt: new Date(Date.now()).toISOString(),
  });
  await host.answersSnapshot(foreman.sessionId);
  assert.deepEqual(await read(), ["Active", 2]);
  assert.equal(host.received("TurnOffer").length, 0);

  await crewCompletes("build part three");
  const limited = host.takeOffer();
  assert.equal(limited.sessionId, foreman.sessionId);
  assert.equal(limited.prompt, full.prompt);
  await host.claims(limited);
  await host.says({
    type: "TurnFailed",
    turnId: limited.turnId,
    reason: "PlanLimitReached",
    detail: "You have hit your 5-hour limit",
    failedAt: new Date(Date.now()).toISOString(),
    resetsAt: new Date(Date.now() + HOUR).toISOString(),
  });
  await host.answersSnapshot(foreman.sessionId);
  assert.deepEqual(await read(), ["Active", 2]);
  assert.equal(world.tenantSql().exec("SELECT turn_id FROM turn_resends").toArray().length, 0);
  assert.equal(host.received("TurnOffer").length, 0);
  const unread = cursor();

  await crewCompletes("build part four");
  const delivered = host.takeOffer();
  assert.equal(delivered.sessionId, foreman.sessionId);
  assert.equal(delivered.prompt, full.prompt);
  await host.claims(delivered);
  await host.finishes(delivered);
  assert.deepEqual(await read(), ["Active", 0]);
  assert.ok(cursor() > unread);
  const backlog = host.takeOffer();
  assert.equal(backlog.sessionId, foreman.sessionId);
  await host.claims(backlog);
  await host.finishes(backlog);

  await crewCompletes("fix part one");
  for (let failure = 1; failure <= 2; failure++) await deliveryFails();
  assert.deepEqual(await read(), ["Active", 2]);
  await deliveryFails();
  const paused = await world.subscription(subscription.subscriptionId);
  assert.equal(paused.state, "Paused");
  assert.equal(paused.state === "Paused" && paused.reason.kind, "DeliveryFailed");
  assert.equal(paused.deliveryFailuresInARow, 3);
});
