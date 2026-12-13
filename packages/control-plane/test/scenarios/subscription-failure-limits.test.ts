import assert from "node:assert/strict";
import { test } from "node:test";
import { World } from "./harness/world.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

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

  const foreman = await world.startSession({ prompt: "plan the epic", tags: ["role:foreman"], boxRetention: "Warm" });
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

  assert.equal(host.received("TurnOffer").length, 0);
  const stopped = await world.fetch(world.owner, "POST", `/v1/sessions/${spare.sessionId}/stop`);
  assert.equal(stopped.status, 200, await stopped.clone().text());
  await host.dropsIdleBox(spareTurn);
  const roomy = host.takeOffer();
  assert.equal(roomy.sessionId, foreman.sessionId);
  assert.equal(roomy.prompt, full.prompt);
  await host.claims(roomy);
  const planLimit = async (turnId: string, reset: number): Promise<void> => {
    await host.says({
      type: "TurnFailed",
      turnId,
      reason: "PlanLimitReached",
      detail: "You have hit your 5-hour limit",
      failedAt: new Date(Date.now()).toISOString(),
      resetsAt: new Date(reset).toISOString(),
    });
    await host.answersSnapshot(foreman.sessionId);
  };
  const resendAt = (): number =>
    Date.parse(String(world.tenantSql().exec("SELECT resend_at FROM turn_resends").one().resend_at));
  const cursor = (): number =>
    Number(
      world
        .tenantSql()
        .exec("SELECT cursor_event_id FROM subscriptions WHERE subscription_id = ?", subscription.subscriptionId)
        .one().cursor_event_id,
    );
  const resendFires = async (): Promise<void> => {
    await world.tick(resendAt() - Date.now());
    await host.beats();
    assert.ok(await world.alarmStep());
  };

  host.quiet();
  const reset = Date.now() + HOUR;
  await planLimit(roomy.turnId, reset);
  assert.deepEqual(await read(), ["Active", 2]);
  assert.equal(resendAt(), reset + 7 * MINUTE);
  const unread = cursor();
  await resendFires();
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

  await host.answersSnapshot(foreman.sessionId);
  const resumed = await world.fetch(world.owner, "POST", `/v1/subscriptions/${subscription.subscriptionId}/resume`);
  assert.equal(resumed.status, 200, await resumed.clone().text());
  let retry = host.takeOffer();
  const batch = retry.prompt;
  for (let attempt = 1; attempt <= 8; attempt++) {
    assert.equal(retry.sessionId, foreman.sessionId);
    assert.equal(retry.prompt, batch);
    await host.claims(retry);
    const next = Date.now() + HOUR;
    await planLimit(retry.turnId, next);
    assert.equal(resendAt(), next + MINUTE * (2 ** attempt - 1));
    await resendFires();
    retry = await host.next("TurnOffer");
  }
  await host.claims(retry);
  await planLimit(retry.turnId, Date.now() + HOUR);
  const spent = await world.subscription(subscription.subscriptionId);
  assert.equal(spent.state === "Paused" && spent.reason.kind, "DeliveryFailed");
  await resendFires();
  await world.settle();
  assert.equal(host.received("TurnOffer").length, 0);
});
