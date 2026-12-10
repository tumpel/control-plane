import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CreateTriggerResultSchema,
  GetTriggerResultSchema,
  ScheduleTriggerSourceSchema,
  TriggerStartRefusalSchema,
} from "@tumpel/schemas";
import { z } from "zod";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

const MINUTE = 60_000;
const SCHEDULE_ALARM_TENANT_ROWS_BOUND = 120;
const REFUSED_SCHEDULE_TENANT_ROWS_BOUND = 12;

test("an alarm fires Cron, At and handover once each within the rows-written bound", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const { session: target } = await startBox(world, host, personaId, "hold the running work", "Warm", [
    "crew:z",
    "crew:a",
  ]);
  const now = Date.now();
  const dueAt = new Date(now + MINUTE).toISOString();

  const { created: cron } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      trigger: {
        name: "cron-start",
        source: {
          kind: "Schedule",
          when: { kind: "Cron", expression: "* * * * *", timeZone: "UTC" },
          repository: "https://github.com/acme/app",
        },
        personaId,
        model: "opus",
        prompt: "run the cron prompt",
      },
      principalId: PRINCIPAL_ID,
      now,
    }),
  );
  assert.equal(cron.kind, "Created");
  const { created: at } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      trigger: {
        name: "at-send",
        source: { kind: "Schedule", when: { kind: "At", at: dueAt } },
        personaId,
        model: "opus",
        prompt: "wake the running session",
        sessionId: target.sessionId,
      },
      principalId: PRINCIPAL_ID,
      now,
    }),
  );
  assert.equal(at.kind, "Created");
  const { created: handover } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      trigger: {
        name: "at-handover",
        source: {
          kind: "Schedule",
          when: { kind: "At", at: dueAt },
          repository: "https://github.com/acme/app",
        },
        personaId,
        model: "opus",
        prompt: "take over the work",
        handover: { sessionId: target.sessionId },
      },
      principalId: PRINCIPAL_ID,
      now,
    }),
  );
  assert.equal(handover.kind, "Created");
  if (cron.kind !== "Created" || at.kind !== "Created" || handover.kind !== "Created") {
    throw new Error("the schedules did not arm");
  }

  await world.tick(MINUTE);
  const before = world.tenantRowsWritten();
  assert.equal(await world.alarmStep(), true);
  const written = world.tenantRowsWritten() - before;
  assert.ok(
    written <= SCHEDULE_ALARM_TENANT_ROWS_BOUND,
    `the alarm wrote ${written} tenant rows, over the ${SCHEDULE_ALARM_TENANT_ROWS_BOUND}-row bound`,
  );

  const sql = world.tenantSql();
  const origins = sql
    .exec<{ session_id: string; trigger_id: string; delivery_id: string }>(
      "SELECT session_id, trigger_id, delivery_id FROM session_trigger_origins WHERE trigger_id IN (?, ?)",
      cron.trigger.triggerId,
      handover.trigger.triggerId,
    )
    .toArray();
  assert.equal(origins.length, 2);
  const cronOrigin = origins.find((row) => row.trigger_id === cron.trigger.triggerId);
  const handoverOrigin = origins.find((row) => row.trigger_id === handover.trigger.triggerId);
  assert.ok(cronOrigin);
  assert.ok(handoverOrigin);
  await host.next("TurnOffer");
  await host.next("TurnOffer");
  assert.equal(cronOrigin.delivery_id, dueAt);
  assert.equal(handoverOrigin.delivery_id, dueAt);

  const cronSession = await world.session(cronOrigin.session_id);
  assert.equal(cronSession.lastTurn.prompt, "run the cron prompt");
  assert.deepEqual(cronSession.startedBy, {
    kind: "Trigger",
    triggerId: cron.trigger.triggerId,
    deliveryId: dueAt,
  });
  const handoverSession = await world.session(handoverOrigin.session_id);
  assert.equal(
    handoverSession.lastTurn.prompt,
    `take over the work\n\nTake over from session ${target.sessionId}. Read the old session's transcript with tumpel_transcript_read.`,
  );
  assert.deepEqual(handoverSession.tags, ["crew:a", "crew:z"]);
  assert.deepEqual(handoverSession.startedBy, {
    kind: "Trigger",
    triggerId: handover.trigger.triggerId,
    deliveryId: dueAt,
  });
  assert.equal(
    Number(sql.exec("SELECT COUNT(*) AS held FROM turns WHERE prompt = 'wake the running session'").one().held),
    1,
  );

  const { trigger: cronAfter } = GetTriggerResultSchema.parse(
    await world.call("getTrigger", { tenantId: TENANT_ID, triggerId: cron.trigger.triggerId }),
  );
  assert.ok(cronAfter);
  const cronSource = ScheduleTriggerSourceSchema.parse(cronAfter.source);
  assert.deepEqual(cronSource.state, {
    kind: "Armed",
    nextRunAt: new Date(Date.parse(dueAt) + MINUTE).toISOString(),
  });
  assert.deepEqual(cronSource.lastRun, { kind: "Ran", dueAt, firedAt: dueAt });
  for (const trigger of [at.trigger, handover.trigger]) {
    const { trigger: gone } = GetTriggerResultSchema.parse(
      await world.call("getTrigger", { tenantId: TENANT_ID, triggerId: trigger.triggerId }),
    );
    assert.equal(gone, null);
  }

  const counts = () => ({
    sessions: Number(sql.exec("SELECT COUNT(*) AS held FROM sessions").one().held),
    turns: Number(sql.exec("SELECT COUNT(*) AS held FROM turns").one().held),
    origins: Number(sql.exec("SELECT COUNT(*) AS held FROM session_trigger_origins").one().held),
  });
  const beforeReplay = counts();
  const replayWritten = world.tenantRowsWritten();
  world.tenantStorage(TENANT_ID).alarmAt = Date.now();
  assert.equal(await world.alarmStep(), true);
  assert.equal(world.tenantRowsWritten() - replayWritten, 0);
  assert.deepEqual(counts(), beforeReplay);
  assert.equal(host.holds("TurnOffer"), false);
});

test("a refused schedule records one refusal, advances Cron and writes nothing on a repeated alarm", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const personaId = await mcpPersona(world);
  const now = Date.now();
  const dueAt = new Date(now + MINUTE).toISOString();
  const { created } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      trigger: {
        name: "refused-cron",
        source: {
          kind: "Schedule",
          when: { kind: "Cron", expression: "* * * * *", timeZone: "UTC" },
          repository: "https://github.com/acme/app",
        },
        personaId,
        model: "opus",
        prompt: "start without a persona",
      },
      principalId: PRINCIPAL_ID,
      now,
    }),
  );
  assert.equal(created.kind, "Created");
  if (created.kind !== "Created") throw new Error("the schedule did not arm");
  const deleted = await world.fetch(world.owner, "DELETE", `/v1/personas/${personaId}`);
  assert.equal(deleted.status, 204, await deleted.clone().text());

  await world.tick(MINUTE);
  const before = world.tenantRowsWritten();
  assert.equal(await world.alarmStep(), true);
  const written = world.tenantRowsWritten() - before;
  assert.ok(
    written <= REFUSED_SCHEDULE_TENANT_ROWS_BOUND,
    `the refused alarm wrote ${written} tenant rows, over the ${REFUSED_SCHEDULE_TENANT_ROWS_BOUND}-row bound`,
  );
  const sql = world.tenantSql();
  const refusals = sql
    .exec<{ payload: string }>("SELECT payload FROM events WHERE payload LIKE '%TriggerStartRefused%'")
    .toArray();
  assert.equal(refusals.length, 1);
  const [stored] = refusals;
  assert.ok(stored);
  const event = z
    .object({
      event: z.literal("TriggerStartRefused"),
      triggerId: z.string(),
      deliveryId: z.string(),
      refusal: TriggerStartRefusalSchema,
    })
    .parse(JSON.parse(stored.payload));
  assert.equal(event.triggerId, created.trigger.triggerId);
  assert.equal(event.deliveryId, dueAt);
  assert.equal(event.refusal.code, "NotFound");

  const { trigger } = GetTriggerResultSchema.parse(
    await world.call("getTrigger", { tenantId: TENANT_ID, triggerId: created.trigger.triggerId }),
  );
  assert.ok(trigger);
  const source = ScheduleTriggerSourceSchema.parse(trigger.source);
  assert.deepEqual(source.state, {
    kind: "Armed",
    nextRunAt: new Date(Date.parse(dueAt) + MINUTE).toISOString(),
  });
  assert.deepEqual(source.lastRun, { kind: "Ran", dueAt, firedAt: dueAt });
  assert.equal(Number(sql.exec("SELECT COUNT(*) AS held FROM sessions").one().held), 0);

  const replayWritten = world.tenantRowsWritten();
  world.tenantStorage(TENANT_ID).alarmAt = Date.now();
  assert.equal(await world.alarmStep(), true);
  assert.equal(world.tenantRowsWritten() - replayWritten, 0);
  assert.equal(
    Number(sql.exec("SELECT COUNT(*) AS held FROM events WHERE payload LIKE '%TriggerStartRefused%'").one().held),
    1,
  );
});

test("an archived target records one refusal and deletes its Cron schedule without a replay", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const { session: target, offer } = await startBox(world, host, personaId, "archive this target", "Warm");
  const now = Date.now();
  const dueAt = new Date(now + MINUTE).toISOString();
  const { created } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      trigger: {
        name: "archived-target",
        source: { kind: "Schedule", when: { kind: "Cron", expression: "* * * * *", timeZone: "UTC" } },
        personaId,
        model: "opus",
        prompt: "send to an archived target",
        sessionId: target.sessionId,
      },
      principalId: PRINCIPAL_ID,
      now,
    }),
  );
  assert.equal(created.kind, "Created");
  if (created.kind !== "Created") throw new Error("the schedule did not arm");
  await host.finishes(offer);
  await world.settle();
  const archived = await world.fetch(world.owner, "POST", `/v1/sessions/${target.sessionId}/archive`);
  assert.equal(archived.status, 200, await archived.clone().text());
  const sql = world.tenantSql();
  const turnsBefore = Number(sql.exec("SELECT COUNT(*) AS held FROM turns").one().held);

  await world.tick(MINUTE);
  assert.equal(await world.alarmStep(), true);
  assert.equal(Number(sql.exec("SELECT COUNT(*) AS held FROM turns").one().held), turnsBefore);
  const { trigger } = GetTriggerResultSchema.parse(
    await world.call("getTrigger", { tenantId: TENANT_ID, triggerId: created.trigger.triggerId }),
  );
  assert.equal(trigger, null);
  const refusals = sql
    .exec<{ payload: string }>("SELECT payload FROM events WHERE payload LIKE '%TriggerStartRefused%'")
    .toArray();
  assert.equal(refusals.length, 1);
  const [stored] = refusals;
  assert.ok(stored);
  const event = z
    .object({
      event: z.literal("TriggerStartRefused"),
      triggerId: z.string(),
      deliveryId: z.string(),
      refusal: TriggerStartRefusalSchema,
    })
    .parse(JSON.parse(stored.payload));
  assert.equal(event.triggerId, created.trigger.triggerId);
  assert.equal(event.deliveryId, dueAt);
  assert.equal(event.refusal.code, "SessionArchived");

  const replayWritten = world.tenantRowsWritten();
  world.tenantStorage(TENANT_ID).alarmAt = Date.now();
  assert.equal(await world.alarmStep(), true);
  assert.equal(world.tenantRowsWritten() - replayWritten, 0);
  assert.equal(Number(sql.exec("SELECT COUNT(*) AS held FROM turns").one().held), turnsBefore);
  assert.equal(
    Number(sql.exec("SELECT COUNT(*) AS held FROM events WHERE payload LIKE '%TriggerStartRefused%'").one().held),
    1,
  );
});
