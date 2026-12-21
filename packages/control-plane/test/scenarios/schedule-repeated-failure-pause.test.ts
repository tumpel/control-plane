import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ArmedScheduleSchema,
  PersonaSchema,
  ScheduleTriggerSourceSchema,
  SecretSetSchema,
  StartedSessionSchema,
  TriggerSchema,
  TurnSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { installApp } from "./harness/github.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { TENANT_ID, World } from "./harness/world.ts";

const ACCESS_DENIED_422 =
  "There is at least one repository that does not exist or is not accessible to the parent installation";
type Trigger = z.infer<typeof TriggerSchema>;

const appOnlyPersona = async (world: World, name: string): Promise<string> => {
  const secretSetResponse = await world.fetch(
    world.owner,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({
      name: `${name}-secrets`,
      secrets: [{ kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: "sk-ant-scenario" }],
    }),
  );
  assert.equal(secretSetResponse.status, 200, await secretSetResponse.clone().text());
  const secretSet = SecretSetSchema.parse(await secretSetResponse.json());
  const personaResponse = await world.fetch(
    world.owner,
    "POST",
    "/v1/personas",
    JSON.stringify({
      name,
      harness: "ClaudeCode",
      secretSetId: secretSet.secretSetId,
      secretSetIds: [secretSet.secretSetId],
      connectorIds: [],
      tumpelMcp: true,
    }),
  );
  assert.equal(personaResponse.status, 200, await personaResponse.clone().text());
  return PersonaSchema.parse(await personaResponse.json()).personaId;
};

const scheduleState = async (world: World, triggerId: string): Promise<string> => {
  const read = TriggerSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/triggers/${triggerId}`)).json());
  return ScheduleTriggerSourceSchema.parse(read.source).state.kind;
};

const createSchedule = async (world: World, body: Record<string, unknown>): Promise<Trigger> => {
  const response = await world.fetch(world.owner, "POST", "/v1/triggers", JSON.stringify(body));
  assert.equal(response.status, 200, await response.clone().text());
  return TriggerSchema.parse(await response.json());
};

test("a transient delivery failure before two denied repository tokens pauses the subscription with the refusal", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await installApp(world.db, TENANT_ID, "acme");
  const host = await world.hostOnline("host-1");
  const personaId = await appOnlyPersona(world, "delivered-foreman");

  const startedResponse = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({
      personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "plan the epic",
      boxRetention: "Warm",
    }),
  );
  assert.equal(startedResponse.status, 200, await startedResponse.clone().text());
  const { session } = StartedSessionSchema.parse(await startedResponse.json());
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  await host.finishes(foremanTurn);
  const subscription = await world.subscribe(session, {
    prompt: "hand out the next step of the epic",
    goal: "the epic is merged",
    events: ["TurnCompleted"],
    crewTags: ["crew:epic"],
  });

  const crew = await world.startSession({ prompt: "build part one", tags: ["crew:epic"] });
  const crewTurn = host.takeOffer();
  assert.equal(crewTurn.sessionId, crew.sessionId);
  await host.claims(crewTurn);
  await host.finishes(crewTurn);

  const delivery = host.takeOffer();
  assert.equal(delivery.sessionId, session.sessionId);
  await host.claims(delivery);
  world.github.answerInstallationToken = () => ({ status: 422, body: { message: ACCESS_DENIED_422 } });
  await host.says({
    type: "TurnFailed",
    turnId: delivery.turnId,
    reason: "HarnessReportedError",
    detail: "workspace routing discovery timed out",
    failedAt: new Date(Date.now()).toISOString(),
  });
  await world.settle();

  const paused = await world.subscription(subscription.subscriptionId);
  assert.equal(paused.state, "Paused");
  assert.equal(paused.state === "Paused" && paused.reason.kind, "ByRequest");
  assert.match(
    paused.state === "Paused" && paused.reason.kind === "ByRequest" ? paused.reason.message : "",
    /RepositoryTokenRefused/,
  );
  assert.equal(paused.deliveryFailuresInARow, 3);
});

test("targeted schedule failures advance only their own trigger streak", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await installApp(world.db, TENANT_ID, "acme");
  const host = await world.hostOnline("host-1");
  const personaId = await appOnlyPersona(world, "isolated-supervisor");

  const startedResponse = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({
      personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "start supervision",
      boxRetention: "Warm",
    }),
  );
  assert.equal(startedResponse.status, 200, await startedResponse.clone().text());
  const { session } = StartedSessionSchema.parse(await startedResponse.json());
  const initialOffer = host.takeOffer();
  await host.claims(initialOffer);
  await host.finishes(initialOffer);

  const first = await createSchedule(world, {
    name: "first-heartbeat",
    source: { kind: "Schedule", when: { kind: "Cron", expression: "*/15 * * * *", timeZone: "UTC" } },
    personaId,
    model: "opus",
    prompt: "first check",
    sessionId: session.sessionId,
  });
  const second = await createSchedule(world, {
    name: "second-heartbeat",
    source: { kind: "Schedule", when: { kind: "Cron", expression: "0 * * * *", timeZone: "UTC" } },
    personaId,
    model: "opus",
    prompt: "second check",
    sessionId: session.sessionId,
  });

  const fireNext = async (trigger: Trigger): Promise<void> => {
    const current = TriggerSchema.parse(
      await (await world.fetch(world.owner, "GET", `/v1/triggers/${trigger.triggerId}`)).json(),
    );
    const nextRunAt = ArmedScheduleSchema.parse(ScheduleTriggerSourceSchema.parse(current.source).state).nextRunAt;
    await world.tick(Date.parse(nextRunAt) - Date.now());
    assert.equal(await world.alarmStep(TENANT_ID), true);
  };

  world.github.answerInstallationToken = () => ({ status: 422, body: { message: ACCESS_DENIED_422 } });
  const manual = await world.sendTurn(session.sessionId, "manual check");
  await world.settle();
  const manualTurn = await world.turn(manual.turnId);
  assert.equal(manualTurn.state, "Failed");
  assert.equal(manualTurn.state === "Failed" ? manualTurn.reason : null, "RepositoryTokenRefused");

  await fireNext(first);
  assert.equal(await scheduleState(world, first.triggerId), "Armed");
  assert.equal(await scheduleState(world, second.triggerId), "Armed");

  await fireNext(first);
  assert.equal(await scheduleState(world, first.triggerId), "Paused");
  assert.equal(await scheduleState(world, second.triggerId), "Armed");

  await fireNext(second);
  assert.equal(await scheduleState(world, second.triggerId), "Armed");
});

test("a scheduled prompt folded under a failing manual head advances its schedule streak", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await installApp(world.db, TENANT_ID, "acme");
  const host = await world.hostOnline("host-1");
  const personaId = await appOnlyPersona(world, "folding-supervisor");

  const startedResponse = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({
      personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "start supervision",
      boxRetention: "Warm",
    }),
  );
  assert.equal(startedResponse.status, 200, await startedResponse.clone().text());
  const { session } = StartedSessionSchema.parse(await startedResponse.json());
  const initialOffer = host.takeOffer();
  await host.claims(initialOffer);
  await host.finishes(initialOffer);

  const trigger = await createSchedule(world, {
    name: "folded-heartbeat",
    source: { kind: "Schedule", when: { kind: "Cron", expression: "*/15 * * * *", timeZone: "UTC" } },
    personaId,
    model: "opus",
    prompt: "scheduled check",
    sessionId: session.sessionId,
  });

  const foldedFailure = async (): Promise<void> => {
    world.github.answerInstallationToken = null;
    await world.sendTurn(session.sessionId, "hold the session");
    const running = await host.next("TurnOffer");
    await host.claims(running);
    world.github.answerInstallationToken = () => ({ status: 422, body: { message: ACCESS_DENIED_422 } });
    const manual = await world.sendTurn(session.sessionId, "manual check");
    const current = TriggerSchema.parse(
      await (await world.fetch(world.owner, "GET", `/v1/triggers/${trigger.triggerId}`)).json(),
    );
    const nextRunAt = ArmedScheduleSchema.parse(ScheduleTriggerSourceSchema.parse(current.source).state).nextRunAt;
    await world.tick(Date.parse(nextRunAt) - Date.now());
    await host.beats();
    while (host.holds("SnapshotRequest")) host.take("SnapshotRequest");
    assert.equal(await world.alarmStep(TENANT_ID), true);
    const scheduledTurnId = (await world.session(session.sessionId)).lastTurnId;
    assert.notEqual(scheduledTurnId, manual.turnId);
    await host.finishes(running);
    await world.settle();
    const head = await world.turn(manual.turnId);
    assert.equal(head.state === "Failed" ? head.reason : null, "RepositoryTokenRefused");
    const folded = await world.turn(scheduledTurnId);
    assert.match(folded.state === "Failed" ? folded.detail : "", new RegExp(`folded into turn ${manual.turnId}`));
  };

  await foldedFailure();
  assert.equal(await scheduleState(world, trigger.triggerId), "Armed");

  await foldedFailure();
  assert.equal(await scheduleState(world, trigger.triggerId), "Paused");
});

test("transient failures, cancellation and success reset consecutive failure streaks", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await installApp(world.db, TENANT_ID, "acme");
  const host = await world.hostOnline("host-1");
  const personaId = await appOnlyPersona(world, "resilient-supervisor");

  const startedResponse = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({
      personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "start supervision",
      boxRetention: "Warm",
    }),
  );
  assert.equal(startedResponse.status, 200, await startedResponse.clone().text());
  const { session } = StartedSessionSchema.parse(await startedResponse.json());
  const initialOffer = host.takeOffer();
  await host.claims(initialOffer);
  await host.finishes(initialOffer);

  const subscription = await world.subscribe(session, {
    prompt: "watch the crew",
    goal: "done",
    events: ["TurnCompleted"],
    crewTags: ["crew:resilient"],
  });
  const trigger = await createSchedule(world, {
    name: "resilient-heartbeat",
    source: { kind: "Schedule", when: { kind: "Cron", expression: "*/15 * * * *", timeZone: "UTC" } },
    personaId,
    model: "opus",
    prompt: "check in",
    sessionId: session.sessionId,
  });

  const fireNext = async (): Promise<void> => {
    const current = TriggerSchema.parse(
      await (await world.fetch(world.owner, "GET", `/v1/triggers/${trigger.triggerId}`)).json(),
    );
    const nextRunAt = ArmedScheduleSchema.parse(ScheduleTriggerSourceSchema.parse(current.source).state).nextRunAt;
    await world.tick(Date.parse(nextRunAt) - Date.now());
    await host.beats();
    while (host.holds("SnapshotRequest")) host.take("SnapshotRequest");
    assert.equal(await world.alarmStep(TENANT_ID), true);
  };

  world.github.answerInstallationToken = () => ({ status: 422, body: { message: ACCESS_DENIED_422 } });
  await fireNext();

  world.github.answerInstallationToken = () => ({ status: 503, body: { message: "Service Unavailable" } });
  await fireNext();

  world.github.answerInstallationToken = () => ({ status: 422, body: { message: ACCESS_DENIED_422 } });
  await fireNext();
  assert.equal((await world.subscription(subscription.subscriptionId)).state, "Active");
  assert.equal(await scheduleState(world, trigger.triggerId), "Armed");
  world.github.answerInstallationToken = null;
  await host.dropsIdleBox(initialOffer);
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await fireNext();
  const held = await world.session(session.sessionId);
  const cancelledResponse = await world.fetch(world.owner, "POST", `/v1/turns/${held.lastTurnId}/cancel`);
  assert.equal(cancelledResponse.status, 200, await cancelledResponse.clone().text());
  assert.equal(TurnSchema.parse(await cancelledResponse.json()).state, "Failed");
  host.report({ memoryHeldMib: 0 });
  await world.settle();

  world.github.answerInstallationToken = () => ({ status: 422, body: { message: ACCESS_DENIED_422 } });
  await fireNext();
  assert.equal((await world.subscription(subscription.subscriptionId)).state, "Active");
  const afterCancellation = TriggerSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/triggers/${trigger.triggerId}`)).json(),
  );
  ArmedScheduleSchema.parse(ScheduleTriggerSourceSchema.parse(afterCancellation.source).state);

  world.github.answerInstallationToken = null;
  await fireNext();
  const okOffer = await host.next("TurnOffer");
  await host.claims(okOffer);
  await host.finishes(okOffer);

  world.github.answerInstallationToken = () => ({ status: 422, body: { message: ACCESS_DENIED_422 } });
  await fireNext();
  assert.equal((await world.subscription(subscription.subscriptionId)).state, "Active");
  const afterResetTrigger = TriggerSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/triggers/${trigger.triggerId}`)).json(),
  );
  ArmedScheduleSchema.parse(ScheduleTriggerSourceSchema.parse(afterResetTrigger.source).state);

  world.github.answerInstallationToken = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await fireNext();
    const transientOffer = await host.next("TurnOffer");
    await host.claims(transientOffer);
    await host.says({
      type: "TurnFailed",
      turnId: transientOffer.turnId,
      reason: "HarnessReportedError",
      detail: "temporary provider timeout",
      failedAt: new Date(Date.now()).toISOString(),
    });
    await host.answersSnapshot(session.sessionId);
  }
  assert.equal((await world.subscription(subscription.subscriptionId)).state, "Active");
  const afterTransientTrigger = TriggerSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/triggers/${trigger.triggerId}`)).json(),
  );
  ArmedScheduleSchema.parse(ScheduleTriggerSourceSchema.parse(afterTransientTrigger.source).state);
});
