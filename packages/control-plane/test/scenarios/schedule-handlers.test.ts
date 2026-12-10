import assert from "node:assert/strict";
import { test } from "node:test";
import { ArmedScheduleSchema, ProblemSchema, ScheduleTriggerSourceSchema, TriggerSchema } from "@tumpel/schemas";
import { TENANT_ID, World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";
import { foremanIdle } from "./trigger-fixtures.ts";

const HOUR = 3_600_000;
const SCHEDULE_STATE_CHANGE_ROWS = 6;

test("a turn schedules, pauses, resumes and deletes only its own wake-ups and handovers", async (t) => {
  const { world, host, personaId, foreman, token, rows } = await foremanIdle(t);
  const own = foreman.session.sessionId;
  const at = new Date(Date.now() + HOUR).toISOString();

  const created = await world.fetch(
    token,
    "POST",
    "/v1/triggers",
    JSON.stringify({
      name: "wake-me",
      source: { kind: "Schedule", when: { kind: "At", at } },
      personaId,
      model: "opus",
      prompt: "wake up and continue the plan",
      sessionId: own,
    }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const wakeUp = TriggerSchema.parse(await created.json());
  assert.equal(wakeUp.sessionId, own);
  assert.equal(wakeUp.principalId, foreman.session.principalId);
  assert.deepEqual(ScheduleTriggerSourceSchema.parse(wakeUp.source).state, { kind: "Armed", nextRunAt: at });

  const handedOver = await world.fetch(
    token,
    "POST",
    "/v1/triggers",
    JSON.stringify({
      name: "hand-my-work-over",
      source: {
        kind: "Schedule",
        when: { kind: "At", at },
        repository: "https://github.com/acme/app",
      },
      personaId,
      model: "opus",
      prompt: "take over the plan and read the linked transcript",
      handover: { sessionId: own },
    }),
  );
  assert.equal(handedOver.status, 200, await handedOver.clone().text());
  const handover = TriggerSchema.parse(await handedOver.json());
  assert.deepEqual(handover.handover, { sessionId: own });

  const crew = await startBox(world, host, personaId, "work that must not be scheduled", "Warm");
  const otherCreated = await world.fetch(
    world.owner,
    "POST",
    "/v1/triggers",
    JSON.stringify({
      name: "wake-crew",
      source: { kind: "Schedule", when: { kind: "At", at } },
      personaId,
      model: "opus",
      prompt: "wake the crew",
      sessionId: crew.session.sessionId,
    }),
  );
  assert.equal(otherCreated.status, 200, await otherCreated.clone().text());
  const other = TriggerSchema.parse(await otherCreated.json());

  const refusedCreates = [
    {
      name: "start-on-my-own",
      source: {
        kind: "Schedule",
        when: { kind: "At", at },
        repository: "https://github.com/acme/app",
      },
      personaId,
      model: "opus",
      prompt: "start without a handover",
    },
    {
      name: "wake-the-crew",
      source: { kind: "Schedule", when: { kind: "At", at } },
      personaId,
      model: "opus",
      prompt: "wake another session",
      sessionId: crew.session.sessionId,
    },
    {
      name: "hand-over-the-crew",
      source: {
        kind: "Schedule",
        when: { kind: "At", at },
        repository: "https://github.com/acme/app",
      },
      personaId,
      model: "opus",
      prompt: "take over another session",
      handover: { sessionId: crew.session.sessionId },
    },
  ];
  const quiet = rows();
  for (const body of refusedCreates) {
    const refused = await world.fetch(token, "POST", "/v1/triggers", JSON.stringify(body));
    assert.equal(refused.status, 403);
    assert.equal(ProblemSchema.parse(await refused.json()).code, "Forbidden");
  }
  for (const [method, action] of [
    ["POST", "pause"],
    ["POST", "resume"],
    ["DELETE", ""],
  ] as const) {
    const path = `/v1/triggers/${other.triggerId}${action === "" ? "" : `/${action}`}`;
    const refused = await world.fetch(token, method, path);
    assert.equal(refused.status, 403);
    assert.equal(ProblemSchema.parse(await refused.json()).code, "Forbidden");
  }
  assert.equal(world.tenantRowsWritten() - quiet.tenant, 0);

  const pausedResponse = await world.fetch(token, "POST", `/v1/triggers/${wakeUp.triggerId}/pause`);
  assert.equal(pausedResponse.status, 200, await pausedResponse.clone().text());
  const paused = TriggerSchema.parse(await pausedResponse.json());
  assert.equal(ScheduleTriggerSourceSchema.parse(paused.source).state.kind, "Paused");
  const pausedAgain = await world.fetch(token, "POST", `/v1/triggers/${wakeUp.triggerId}/pause`);
  assert.equal(pausedAgain.status, 200, await pausedAgain.clone().text());
  assert.deepEqual(TriggerSchema.parse(await pausedAgain.json()), paused);

  const resumedResponse = await world.fetch(token, "POST", `/v1/triggers/${wakeUp.triggerId}/resume`);
  assert.equal(resumedResponse.status, 200, await resumedResponse.clone().text());
  const resumed = TriggerSchema.parse(await resumedResponse.json());
  assert.deepEqual(ScheduleTriggerSourceSchema.parse(resumed.source).state, { kind: "Armed", nextRunAt: at });
  const resumedAgain = await world.fetch(token, "POST", `/v1/triggers/${wakeUp.triggerId}/resume`);
  assert.equal(resumedAgain.status, 200, await resumedAgain.clone().text());
  assert.deepEqual(TriggerSchema.parse(await resumedAgain.json()), resumed);

  const removedHandover = await world.fetch(token, "DELETE", `/v1/triggers/${handover.triggerId}`);
  assert.equal(removedHandover.status, 204, await removedHandover.clone().text());
  const removedWakeUp = await world.fetch(token, "DELETE", `/v1/triggers/${wakeUp.triggerId}`);
  assert.equal(removedWakeUp.status, 204, await removedWakeUp.clone().text());
  const kept = await world.fetch(world.owner, "GET", `/v1/triggers/${other.triggerId}`);
  assert.deepEqual(TriggerSchema.parse(await kept.json()), other);
});

test("an Owner pauses and resumes a schedule while a Member is refused every schedule write", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const personaId = await mcpPersona(world);
  const at = new Date(Date.now() + HOUR).toISOString();
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/triggers",
    JSON.stringify({
      name: "morning-briefing",
      source: {
        kind: "Schedule",
        when: { kind: "Cron", expression: "0 7 * * *", timeZone: "UTC" },
        repository: "https://github.com/acme/app",
      },
      personaId,
      model: "opus",
      prompt: "plan the day",
    }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  let schedule = TriggerSchema.parse(await created.json());

  const updated = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/triggers/${schedule.triggerId}`,
    JSON.stringify({ prompt: "plan the day briefly" }),
  );
  assert.equal(updated.status, 200, await updated.clone().text());
  schedule = TriggerSchema.parse(await updated.json());
  assert.equal(schedule.prompt, "plan the day briefly");

  const invited = await world.fetch(
    world.owner,
    "POST",
    "/v1/invitations",
    JSON.stringify({ email: "member@example.com", role: "Member" }),
  );
  const invitation = new URL((await invited.json()).acceptUrl).searchParams.get("token");
  const accepted = await world.postJson(
    "/v1/invitations/accept",
    { token: invitation },
    world.browser("member@example.com"),
  );
  assert.equal(accepted.status, 200, await accepted.clone().text());
  const member = { tenantId: TENANT_ID, token: (await world.device(TENANT_ID, "member@example.com")).token };

  const written = world.tenantRowsWritten();
  const memberCreate = await world.fetch(
    member,
    "POST",
    "/v1/triggers",
    JSON.stringify({
      name: "member-schedule",
      source: {
        kind: "Schedule",
        when: { kind: "At", at },
        repository: "https://github.com/acme/app",
      },
      personaId,
      model: "opus",
      prompt: "a Member cannot schedule this",
    }),
  );
  assert.equal(memberCreate.status, 403);
  assert.equal(ProblemSchema.parse(await memberCreate.json()).code, "OwnerRequired");
  for (const [method, action] of [
    ["POST", "pause"],
    ["POST", "resume"],
    ["DELETE", ""],
  ] as const) {
    const path = `/v1/triggers/${schedule.triggerId}${action === "" ? "" : `/${action}`}`;
    const refused = await world.fetch(member, method, path);
    assert.equal(refused.status, 403);
    assert.equal(ProblemSchema.parse(await refused.json()).code, "OwnerRequired");
  }
  assert.equal(world.tenantRowsWritten(), written);

  const beforePause = world.tenantRowsWritten();
  const pausedResponse = await world.fetch(world.owner, "POST", `/v1/triggers/${schedule.triggerId}/pause`);
  assert.equal(pausedResponse.status, 200, await pausedResponse.clone().text());
  const paused = TriggerSchema.parse(await pausedResponse.json());
  assert.equal(ScheduleTriggerSourceSchema.parse(paused.source).state.kind, "Paused");
  assert.equal(world.tenantRowsWritten() - beforePause, SCHEDULE_STATE_CHANGE_ROWS);
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, null);
  const beforePausedAgain = world.tenantRowsWritten();
  const pausedAgain = await world.fetch(world.owner, "POST", `/v1/triggers/${schedule.triggerId}/pause`);
  assert.equal(pausedAgain.status, 200, await pausedAgain.clone().text());
  assert.deepEqual(TriggerSchema.parse(await pausedAgain.json()), paused);
  assert.equal(world.tenantRowsWritten(), beforePausedAgain);

  const beforeResume = world.tenantRowsWritten();
  const resumedResponse = await world.fetch(world.owner, "POST", `/v1/triggers/${schedule.triggerId}/resume`);
  assert.equal(resumedResponse.status, 200, await resumedResponse.clone().text());
  const resumed = TriggerSchema.parse(await resumedResponse.json());
  const resumedSource = ScheduleTriggerSourceSchema.parse(resumed.source);
  const armed = ArmedScheduleSchema.parse(resumedSource.state);
  assert.equal(resumedSource.when.kind, "Cron");
  assert.equal(world.tenantRowsWritten() - beforeResume, SCHEDULE_STATE_CHANGE_ROWS);
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, Date.parse(armed.nextRunAt));
  const beforeResumedAgain = world.tenantRowsWritten();
  const resumedAgain = await world.fetch(world.owner, "POST", `/v1/triggers/${schedule.triggerId}/resume`);
  assert.equal(resumedAgain.status, 200, await resumedAgain.clone().text());
  assert.deepEqual(TriggerSchema.parse(await resumedAgain.json()), resumed);
  assert.equal(world.tenantRowsWritten(), beforeResumedAgain);

  const removed = await world.fetch(world.owner, "DELETE", `/v1/triggers/${schedule.triggerId}`);
  assert.equal(removed.status, 204, await removed.clone().text());
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, null);
});
