import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CreateTriggerResultSchema,
  DeleteSessionResultSchema,
  DeleteTriggerResultSchema,
  GetTriggerResultSchema,
  ListTriggersResultSchema,
  ScheduleTriggerSourceSchema,
  TriggerSchema,
  TriggerSummarySchema,
  UpdateTriggerResultSchema,
} from "@tumpel/schemas";
import { z } from "zod";
import { type Host, PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";
import { statusTrigger } from "./trigger-fixtures.ts";

const MINUTE = 60_000;
const SESSION_TARGET_CAP = 10;
const SCHEDULE_CREATE_TENANT_ROWS = 10;
type Trigger = z.infer<typeof TriggerSchema>;

const BoxTeardownSchema = z.object({ boxId: z.string() });

const personaIdOf = async (world: World): Promise<string> => {
  const { personas } = z
    .object({ personas: z.array(z.object({ personaId: z.string() })) })
    .parse(await world.call("listPersonas", { tenantId: TENANT_ID }));
  const persona = personas[0];
  if (persona === undefined) throw new Error("the tenant opened without a persona");
  return persona.personaId;
};

const stopped = async (world: World, host: Host, sessionId: string): Promise<void> => {
  await world.call("stopSession", { tenantId: TENANT_ID, sessionId, cancelledBy: null, now: Date.now() });
  const teardown = BoxTeardownSchema.parse(host.take("BoxTeardown"));
  await host.says({ type: "BoxGone", sessionId, boxId: teardown.boxId });
  assert.equal((await world.session(sessionId)).state, "Stopped");
};

test("a Cron schedule stores its next run in its time zone, arms the alarm at it and re-arms when its owner changes the when", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const personaId = await personaIdOf(world);
  const now = Date.parse("2027-03-27T12:34:56Z");
  const written = world.tenantRowsWritten();

  const { created } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      trigger: {
        name: "morning-briefing",
        source: {
          kind: "Schedule",
          when: { kind: "Cron", expression: "0 7 * * *", timeZone: "Europe/Amsterdam" },
          repository: "https://github.com/acme/app",
        },
        personaId,
        model: "opus",
        prompt: "plan the day",
      },
      principalId: PRINCIPAL_ID,
      now,
    }),
  );
  assert.equal(created.kind, "Created");
  assert.equal(world.tenantRowsWritten() - written, SCHEDULE_CREATE_TENANT_ROWS);
  const trigger = created.trigger;
  const source = ScheduleTriggerSourceSchema.parse(trigger.source);
  assert.deepEqual(source.when, { kind: "Cron", expression: "0 7 * * *", timeZone: "Europe/Amsterdam" });
  assert.equal(source.repository, "https://github.com/acme/app");
  assert.deepEqual(source.state, { kind: "Armed", nextRunAt: "2027-03-28T05:00:00.000Z" });
  assert.deepEqual(source.lastRun, { kind: "Never" });
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, Date.parse("2027-03-28T05:00:00.000Z"));

  const { trigger: read } = GetTriggerResultSchema.parse(
    await world.call("getTrigger", { tenantId: TENANT_ID, triggerId: trigger.triggerId }),
  );
  assert.deepEqual(read, trigger);
  const { triggers } = ListTriggersResultSchema.parse(await world.call("listTriggers", { tenantId: TENANT_ID }));
  assert.deepEqual(triggers, [TriggerSummarySchema.parse(trigger)]);

  const { updated } = UpdateTriggerResultSchema.parse(
    await world.call("updateTrigger", {
      tenantId: TENANT_ID,
      triggerId: trigger.triggerId,
      patch: { prompt: "plan the day, briefly" },
      principalId: PRINCIPAL_ID,
      now: now + MINUTE,
    }),
  );
  assert.equal(updated.kind, "Updated");
  const kept = ScheduleTriggerSourceSchema.parse(updated.trigger.source);
  assert.equal(updated.trigger.prompt, "plan the day, briefly");
  assert.deepEqual(kept.state, { kind: "Armed", nextRunAt: "2027-03-28T05:00:00.000Z" });

  const { updated: reArmed } = UpdateTriggerResultSchema.parse(
    await world.call("updateTrigger", {
      tenantId: TENANT_ID,
      triggerId: trigger.triggerId,
      patch: {
        source: {
          kind: "Schedule",
          when: { kind: "Cron", expression: "*/15 * * * *", timeZone: "UTC" },
          repository: "https://github.com/acme/app",
        },
      },
      principalId: PRINCIPAL_ID,
      now: now + 2 * MINUTE,
    }),
  );
  assert.equal(reArmed.kind, "Updated");
  const moved = ScheduleTriggerSourceSchema.parse(reArmed.trigger.source);
  assert.deepEqual(moved.when, { kind: "Cron", expression: "*/15 * * * *", timeZone: "UTC" });
  assert.deepEqual(moved.state, { kind: "Armed", nextRunAt: "2027-03-27T12:45:00.000Z" });
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, Date.parse("2027-03-27T12:45:00.000Z"));

  const beforeOverdue = world.tenantRowsWritten();
  const { created: overdue } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      trigger: {
        name: "catch-up",
        source: {
          kind: "Schedule",
          when: { kind: "At", at: "2026-12-10T07:00:00Z" },
          repository: "https://github.com/acme/app",
        },
        personaId,
        model: "opus",
        prompt: "catch up at once",
      },
      principalId: PRINCIPAL_ID,
      now,
    }),
  );
  assert.equal(overdue.kind, "Created");
  assert.equal(world.tenantRowsWritten() - beforeOverdue, SCHEDULE_CREATE_TENANT_ROWS);
  const overdueSource = ScheduleTriggerSourceSchema.parse(overdue.trigger.source);
  assert.deepEqual(overdueSource.state, { kind: "Armed", nextRunAt: "2027-03-27T12:34:56.000Z" });
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, now);

  for (const triggerId of [trigger.triggerId, overdue.trigger.triggerId]) {
    const { deleted } = DeleteTriggerResultSchema.parse(
      await world.call("deleteTrigger", { tenantId: TENANT_ID, triggerId, now }),
    );
    assert.equal(deleted, true);
  }
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, null);
});

test("a session's wake-ups take no targeted cap in either direction and leave room for a GitHub trigger", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const { session } = await startBox(world, host, personaId, "hold the work", "Warm");
  const now = Date.now();
  const created = async (trigger: { name: string; source: unknown; sessionId?: string }) =>
    CreateTriggerResultSchema.parse(
      await world.call("createTrigger", {
        tenantId: TENANT_ID,
        caller: { kind: "Person", principalId: PRINCIPAL_ID },
        trigger: { personaId, model: "opus", prompt: "wake up and plan", ...trigger },
        principalId: PRINCIPAL_ID,
        now: Date.now(),
      }),
    ).created;
  const wakeUps: Trigger[] = [];
  for (let count = 1; count <= SESSION_TARGET_CAP + 1; count += 1) {
    const made = await created({
      name: `wake-${count}`,
      source: { kind: "Schedule", when: { kind: "Cron", expression: "* * * * *", timeZone: "UTC" } },
      sessionId: session.sessionId,
    });
    assert.equal(made.kind, "Created");
    wakeUps.push(made.trigger);
  }
  for (const wakeUp of wakeUps) {
    assert.equal(wakeUp.sessionId, session.sessionId);
    const wakeSource = ScheduleTriggerSourceSchema.parse(wakeUp.source);
    assert.equal(wakeSource.state.kind, "Armed");
  }
  const [first] = wakeUps;
  assert.ok(first);
  const { updated } = UpdateTriggerResultSchema.parse(
    await world.call("updateTrigger", {
      tenantId: TENANT_ID,
      triggerId: first.triggerId,
      patch: { prompt: "wake up again" },
      principalId: PRINCIPAL_ID,
      now,
    }),
  );
  assert.equal(updated.kind, "Targeted");

  const github = await world.fetch(
    world.owner,
    "POST",
    "/v1/triggers",
    JSON.stringify(statusTrigger("agent-review", personaId, session.sessionId)),
  );
  assert.equal(github.status, 200, await github.clone().text());
  const targeted = TriggerSchema.parse(await github.json());
  assert.equal(targeted.sessionId, session.sessionId);
  const gitHubs = [targeted];
  for (let count = 2; count <= SESSION_TARGET_CAP; count += 1) {
    const made = await created(statusTrigger(`fill-${count}`, personaId, session.sessionId));
    assert.equal(made.kind, "Created");
    gitHubs.push(made.trigger);
  }
  const crowded = await created({
    name: "wake-after-the-cap",
    source: { kind: "Schedule", when: { kind: "Cron", expression: "* * * * *", timeZone: "UTC" } },
    sessionId: session.sessionId,
  });
  assert.equal(crowded.kind, "Created");
  if (crowded.kind === "Created") wakeUps.push(crowded.trigger);
  const refused = await created(statusTrigger("over-cap", personaId, session.sessionId));
  assert.equal(refused.kind, "LimitReached");
  if (refused.kind === "LimitReached") assert.equal(refused.scope, "Session");

  const { triggers } = ListTriggersResultSchema.parse(await world.call("listTriggers", { tenantId: TENANT_ID }));
  assert.deepEqual(
    new Map(triggers.map((each) => [each.triggerId, each])),
    new Map([...wakeUps, ...gitHubs].map((each) => [each.triggerId, TriggerSummarySchema.parse(each)])),
  );
});

test("an At handover arms at its time and a deleted session takes its handover trigger with it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const { session, offer } = await startBox(world, host, personaId, "hold the work for the handover", "Warm");
  const now = Date.now();
  const at = new Date(now + 5 * MINUTE).toISOString();
  const { created } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      trigger: {
        name: "hand-the-work-over",
        source: { kind: "Schedule", when: { kind: "At", at }, repository: "https://github.com/acme/app" },
        personaId,
        model: "opus",
        prompt: "take over",
        handover: { sessionId: session.sessionId },
      },
      principalId: PRINCIPAL_ID,
      now,
    }),
  );
  assert.equal(created.kind, "Created");
  const handover = created.trigger;
  assert.deepEqual(handover.handover, { sessionId: session.sessionId });
  const handoverSource = ScheduleTriggerSourceSchema.parse(handover.source);
  assert.deepEqual(handoverSource.state, { kind: "Armed", nextRunAt: at });
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, Date.parse(at));

  const { updated } = UpdateTriggerResultSchema.parse(
    await world.call("updateTrigger", {
      tenantId: TENANT_ID,
      triggerId: handover.triggerId,
      patch: { prompt: "take over, please" },
      principalId: PRINCIPAL_ID,
      now,
    }),
  );
  assert.equal(updated.kind, "Targeted");

  await host.finishes(offer);
  await stopped(world, host, session.sessionId);
  const { deleted } = DeleteSessionResultSchema.parse(
    await world.call("deleteSession", { tenantId: TENANT_ID, sessionId: session.sessionId }),
  );
  assert.equal(deleted.kind, "Deleted");
  assert.deepEqual(deleted.triggerIds, []);
  const { trigger: gone } = GetTriggerResultSchema.parse(
    await world.call("getTrigger", { tenantId: TENANT_ID, triggerId: handover.triggerId }),
  );
  assert.equal(gone, null);
  assert.deepEqual(world.tenantSql().exec("SELECT trigger_id FROM trigger_schedule_dues").toArray(), []);
});
