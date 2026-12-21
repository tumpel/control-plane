import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import {
  ArmedScheduleSchema,
  EventFrameSchema,
  EventPageSchema,
  PausedScheduleSchema,
  PersonaSchema,
  ScheduleTriggerSourceSchema,
  SecretSetSchema,
  SessionPageSchema,
  SessionSchema,
  StartedSessionSchema,
  SubscriptionSchema,
  TriggerSchema,
  TurnSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { installApp } from "./harness/github.ts";
import { openSocket } from "./harness/server.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { TENANT_ID, World } from "./harness/world.ts";

const MINUTE = 60_000;
const DAY_SECONDS = 24 * 60 * 60;
const FAILURE_PAUSE_ROWS = 80;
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

test("repeated RepositoryTokenRefused on scheduled turns pauses the subscription and trigger with that reason and surfaces on session reads", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await installApp(world.db, TENANT_ID, "acme");
  const host = await world.hostOnline("host-1");
  await world.idlesFor(DAY_SECONDS);
  const personaId = await appOnlyPersona(world, "supervisor");

  const startedResponse = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({
      personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "supervise the repository",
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
    goal: "every bug is triaged",
    events: ["TurnCompleted", "TurnFailed"],
    crewTags: ["crew:triage"],
  });
  const trigger = await createSchedule(world, {
    name: "triage-heartbeat",
    source: { kind: "Schedule", when: { kind: "Cron", expression: "*/15 * * * *", timeZone: "UTC" } },
    personaId,
    model: "opus",
    prompt: "check the queue",
    sessionId: session.sessionId,
  });

  world.github.answerInstallationToken = () => ({ status: 422, body: { message: ACCESS_DENIED_422 } });

  const firstDue = ArmedScheduleSchema.parse(ScheduleTriggerSourceSchema.parse(trigger.source).state).nextRunAt;
  await world.tick(Date.parse(firstDue) - Date.now());
  assert.equal(await world.alarmStep(TENANT_ID), true);

  const afterFirstSession = await world.session(session.sessionId);
  assert.equal(afterFirstSession.lastTurnState, "Failed");
  assert.equal(afterFirstSession.lastTurn.state, "Failed");
  assert.equal(afterFirstSession.lastTurn.reason, "RepositoryTokenRefused");
  assert.match(afterFirstSession.lastTurn.detail, /422/);
  const firstFailedTurnId = afterFirstSession.lastTurnId;

  const afterFirstSub = await world.subscription(subscription.subscriptionId);
  assert.equal(afterFirstSub.state, "Active");
  const afterFirstTrigger = TriggerSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/triggers/${trigger.triggerId}`)).json(),
  );
  const secondDue = ArmedScheduleSchema.parse(
    ScheduleTriggerSourceSchema.parse(afterFirstTrigger.source).state,
  ).nextRunAt;

  const eventSocket = openSocket(`${world.origin.replace(/^http/, "ws")}/v1/events`, {
    headers: { authorization: `Bearer ${world.owner.token}` },
  });
  const liveEvents: z.infer<typeof EventFrameSchema>[] = [];
  eventSocket.on("message", (data) => liveEvents.push(EventFrameSchema.parse(JSON.parse(String(data)))));
  await once(eventSocket, "open");
  await world.settle();

  const beforeSecondTick = world.tenantRowsWritten();
  await world.tick(Date.parse(secondDue) - Date.now());
  assert.equal(await world.alarmStep(TENANT_ID), true);
  const pauseRowsWritten = world.tenantRowsWritten() - beforeSecondTick;
  assert.ok(pauseRowsWritten <= FAILURE_PAUSE_ROWS, `pausing on repeated failure wrote ${pauseRowsWritten} rows`);
  await world.settle();

  assert.ok(
    liveEvents.some(
      (event) =>
        event.event === "SubscriptionPaused" &&
        event.reason.kind === "ByRequest" &&
        /RepositoryTokenRefused/.test(event.reason.message),
    ),
  );
  assert.ok(
    liveEvents.some(
      (event) =>
        event.event === "TriggerStartRefused" &&
        event.triggerId === trigger.triggerId &&
        event.refusal.code === "GitHubRefused" &&
        /RepositoryTokenRefused/.test(event.refusal.detail),
    ),
  );
  eventSocket.close();

  const sessionResponse = await world.fetch(world.owner, "GET", `/v1/sessions/${session.sessionId}`);
  assert.equal(sessionResponse.status, 200);
  const afterSecondSession = SessionSchema.parse(await sessionResponse.json());
  assert.notEqual(afterSecondSession.lastTurnId, firstFailedTurnId);
  assert.equal(afterSecondSession.lastTurnState, "Failed");
  assert.equal(afterSecondSession.lastTurn.state, "Failed");
  assert.equal(afterSecondSession.lastTurn.reason, "RepositoryTokenRefused");
  assert.match(afterSecondSession.lastTurn.detail, /422/);

  const listedSessions = SessionPageSchema.parse(
    await (await world.fetch(world.owner, "GET", "/v1/sessions?limit=50")).json(),
  ).items;
  const listed = listedSessions.find((each) => each.sessionId === session.sessionId);
  assert.ok(listed);
  assert.equal(listed.lastTurnState, "Failed");
  assert.equal(listed.lastTurn.state, "Failed");
  assert.equal(listed.lastTurn.reason, "RepositoryTokenRefused");

  const pausedSub = SubscriptionSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/subscriptions/${subscription.subscriptionId}`)).json(),
  );
  assert.equal(pausedSub.state, "Paused");
  assert.equal(pausedSub.reason.kind, "ByRequest");
  assert.match(pausedSub.reason.message, /RepositoryTokenRefused/);
  assert.match(pausedSub.reason.message, new RegExp(afterSecondSession.lastTurnId));

  const pausedTrigger = TriggerSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/triggers/${trigger.triggerId}`)).json(),
  );
  PausedScheduleSchema.parse(ScheduleTriggerSourceSchema.parse(pausedTrigger.source).state);
  const lifecycleDues = world
    .tenantSql()
    .exec<{ due_at: number }>("SELECT due_at FROM session_lifecycle_dues")
    .toArray()
    .map((row) => row.due_at);
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, Math.min(Date.parse(pausedSub.expiresAt), ...lifecycleDues));

  const pausedEvents = EventPageSchema.parse(
    await (
      await world.fetch(
        world.owner,
        "GET",
        `/v1/events?afterEventId=0&event=SubscriptionPaused&sessionId=${session.sessionId}`,
      )
    ).json(),
  ).events;
  assert.equal(pausedEvents.length, 1);
  const subPaused = pausedEvents[0];
  assert.ok(subPaused && subPaused.event === "SubscriptionPaused");
  assert.equal(subPaused.reason.kind, "ByRequest");
  assert.match(subPaused.reason.message, /RepositoryTokenRefused/);

  const triggerEvents = EventPageSchema.parse(
    await (
      await world.fetch(
        world.owner,
        "GET",
        `/v1/events?afterEventId=0&event=TriggerStartRefused&triggerId=${trigger.triggerId}`,
      )
    ).json(),
  ).events;
  assert.equal(triggerEvents.length, 1);
  const triggerRefused = triggerEvents[0];
  assert.ok(triggerRefused && triggerRefused.event === "TriggerStartRefused");
  assert.equal(triggerRefused.refusal.code, "GitHubRefused");
  assert.match(triggerRefused.refusal.detail, /RepositoryTokenRefused/);

  const tokenRequestsBeforeThirdTick = world.github.tokenRequests.length;
  await world.tick(15 * MINUTE);
  assert.equal(await world.alarmStep(TENANT_ID), false);
  assert.equal(world.github.tokenRequests.length, tokenRequestsBeforeThirdTick);
  assert.equal(host.holds("TurnOffer"), false);

  world.github.answerInstallationToken = null;
  const resumedSubResponse = await world.fetch(
    world.owner,
    "POST",
    `/v1/subscriptions/${subscription.subscriptionId}/resume`,
  );
  assert.equal(resumedSubResponse.status, 200, await resumedSubResponse.clone().text());
  assert.equal(SubscriptionSchema.parse(await resumedSubResponse.json()).state, "Active");

  const resumedTriggerResponse = await world.fetch(world.owner, "POST", `/v1/triggers/${trigger.triggerId}/resume`);
  assert.equal(resumedTriggerResponse.status, 200, await resumedTriggerResponse.clone().text());
  const resumedTrigger = TriggerSchema.parse(await resumedTriggerResponse.json());
  const nextDue = ArmedScheduleSchema.parse(ScheduleTriggerSourceSchema.parse(resumedTrigger.source).state).nextRunAt;

  await world.tick(Date.parse(nextDue) - Date.now());
  await host.beats();
  while (host.holds("SnapshotRequest")) host.take("SnapshotRequest");
  assert.equal(await world.alarmStep(TENANT_ID), true);
  const recoveredOffer = await host.next("TurnOffer");
  assert.equal(recoveredOffer.sessionId, session.sessionId);
  await host.claims(recoveredOffer);
  await host.finishes(recoveredOffer);

  const recoveredSession = await world.session(session.sessionId);
  assert.equal(recoveredSession.lastTurnState, "Completed");
});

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

test("repeated RepositoryTokenRefused on an untargeted Cron schedule pauses the trigger with that reason", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await installApp(world.db, TENANT_ID, "acme");
  await world.hostOnline("host-1");
  const personaId = await appOnlyPersona(world, "scheduled-worker");
  const trigger = await createSchedule(world, {
    name: "nightly-check",
    source: {
      kind: "Schedule",
      when: { kind: "Cron", expression: "*/15 * * * *", timeZone: "UTC" },
      repository: "https://github.com/acme/app",
    },
    personaId,
    model: "opus",
    prompt: "run the scheduled check",
  });

  world.github.answerInstallationToken = () => ({ status: 422, body: { message: ACCESS_DENIED_422 } });

  const firstDue = ArmedScheduleSchema.parse(ScheduleTriggerSourceSchema.parse(trigger.source).state).nextRunAt;
  await world.tick(Date.parse(firstDue) - Date.now());
  assert.equal(await world.alarmStep(TENANT_ID), true);
  const afterFirst = TriggerSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/triggers/${trigger.triggerId}`)).json(),
  );
  const secondDue = ArmedScheduleSchema.parse(ScheduleTriggerSourceSchema.parse(afterFirst.source).state).nextRunAt;

  const beforeSecondTick = world.tenantRowsWritten();
  await world.tick(Date.parse(secondDue) - Date.now());
  assert.equal(await world.alarmStep(TENANT_ID), true);
  const pauseRowsWritten = world.tenantRowsWritten() - beforeSecondTick;
  assert.ok(pauseRowsWritten <= FAILURE_PAUSE_ROWS, `pausing on repeated failure wrote ${pauseRowsWritten} rows`);

  const paused = TriggerSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/triggers/${trigger.triggerId}`)).json(),
  );
  PausedScheduleSchema.parse(ScheduleTriggerSourceSchema.parse(paused.source).state);
  const lifecycleDue = world.tenantSql().exec("SELECT min(due_at) AS due FROM session_lifecycle_dues").one().due;
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, lifecycleDue);

  const startedSessions = SessionPageSchema.parse(
    await (await world.fetch(world.owner, "GET", `/v1/sessions?limit=50&triggerId=${trigger.triggerId}`)).json(),
  ).items;
  assert.equal(startedSessions.length, 2);
  for (const started of startedSessions) {
    assert.equal(started.lastTurnState, "Failed");
    assert.equal(started.lastTurn.state, "Failed");
    assert.equal(started.lastTurn.reason, "RepositoryTokenRefused");
  }

  const triggerEvents = EventPageSchema.parse(
    await (
      await world.fetch(
        world.owner,
        "GET",
        `/v1/events?afterEventId=0&event=TriggerStartRefused&triggerId=${trigger.triggerId}`,
      )
    ).json(),
  ).events;
  assert.equal(triggerEvents.length, 1);
  const triggerRefused = triggerEvents[0];
  assert.ok(triggerRefused && triggerRefused.event === "TriggerStartRefused");
  assert.equal(triggerRefused.refusal.code, "GitHubRefused");
  assert.match(triggerRefused.refusal.detail, /RepositoryTokenRefused/);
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
