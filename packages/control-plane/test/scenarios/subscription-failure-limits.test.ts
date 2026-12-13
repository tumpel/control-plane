import assert from "node:assert/strict";
import { test } from "node:test";
import { World } from "./harness/world.ts";

test("a foreman pauses CrewFailing only after the limit of crew failures in a row, and a crew success resets the count", async (t) => {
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
    events: ["SessionFailed"],
    crewTags: ["crew:epic"],
  });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  await host.finishes(foremanTurn);

  const crew = await world.startSession({ prompt: "build part one", tags: ["crew:epic"] });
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
  assert.deepEqual(paused.state === "Paused" && paused.reason, { kind: "CrewFailing" });
  assert.equal(paused.crewFailuresInARow, 10);
});

test("a foreman pauses DeliveryFailed only after the limit of delivery failures in a row, and a delivered turn resets the count", async (t) => {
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
  const spare = await world.startSession({ prompt: "idle beside the epic", tags: [], boxRetention: "Warm" });
  const spareTurn = host.takeOffer();
  await host.claims(spareTurn);
  await host.finishes(spareTurn);

  await crewCompletes("build part two");
  for (let failure = 1; failure <= 2; failure++) await deliveryFails();
  assert.deepEqual(await read(), ["Active", 2]);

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

  const stopped = await world.fetch(world.owner, "POST", `/v1/sessions/${spare.sessionId}/stop`);
  assert.equal(stopped.status, 200, await stopped.clone().text());
  await host.dropsIdleBox(spareTurn);
  const roomy = host.takeOffer();
  assert.equal(roomy.sessionId, foreman.sessionId);
  assert.equal(roomy.prompt, full.prompt);
  await host.claims(roomy);
  const reset = Date.now() + 60 * 60_000;
  await host.says({
    type: "TurnFailed",
    turnId: roomy.turnId,
    reason: "PlanLimitReached",
    detail: "You have hit your 5-hour limit",
    failedAt: new Date(Date.now()).toISOString(),
    resetsAt: new Date(reset).toISOString(),
  });
  await host.answersSnapshot(foreman.sessionId);
  assert.deepEqual(await read(), ["Active", 2]);

  const cursor = (): number =>
    Number(
      world
        .tenantSql()
        .exec("SELECT cursor_event_id FROM subscriptions WHERE subscription_id = ?", subscription.subscriptionId)
        .one().cursor_event_id,
    );
  const unread = cursor();
  await world.tick(reset - Date.now());
  await host.beats();
  assert.ok(await world.alarmStep());
  const resent = await host.next("TurnOffer");
  assert.equal(resent.sessionId, foreman.sessionId);
  assert.equal(resent.prompt, full.prompt);
  await host.claims(resent);
  await host.finishes(resent);
  assert.deepEqual(await read(), ["Active", 0]);
  assert.ok(cursor() > unread);

  await crewCompletes("fix part one");
  for (let failure = 1; failure <= 2; failure++) await deliveryFails();
  assert.deepEqual(await read(), ["Active", 2]);
  await deliveryFails();
  const paused = await world.subscription(subscription.subscriptionId);
  assert.equal(paused.state, "Paused");
  assert.equal(paused.state === "Paused" && paused.reason.kind, "DeliveryFailed");
  assert.equal(paused.deliveryFailuresInARow, 3);
});

test("a foreman pauses after ten plan limit failures in a row on its own session", async (t) => {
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
  const limited = async (): Promise<void> => {
    await world.sendTurn(foreman.sessionId, "carry on with the epic");
    const turn = host.takeOffer();
    await host.claims(turn);
    await host.says({
      type: "TurnFailed",
      turnId: turn.turnId,
      reason: "PlanLimitReached",
      detail: "You have hit your 5-hour limit",
      failedAt: new Date(Date.now()).toISOString(),
    });
    await host.answersSnapshot(foreman.sessionId);
  };

  for (let failure = 1; failure <= 9; failure++) await limited();
  assert.equal((await world.subscription(subscription.subscriptionId)).state, "Active");
  await limited();
  const paused = await world.subscription(subscription.subscriptionId);
  assert.equal(paused.state, "Paused");
  assert.match(
    paused.state === "Paused" && paused.reason.kind === "ByRequest" ? paused.reason.message : "",
    /PlanLimitReached/,
  );
});
