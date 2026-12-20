import assert from "node:assert/strict";
import { once } from "node:events";
import { mock, test } from "node:test";
import {
  CreateTriggerResultSchema,
  GetTriggerResultSchema,
  ScheduleTriggerSourceSchema,
  TriggerSchema,
  TriggerStartRefusalSchema,
} from "@tumpel/schemas";
import { SessionPageSchema } from "@tumpel/session-list-schemas";
import { z } from "zod";
import { openSocket, request } from "./harness/server.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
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
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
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
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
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
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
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

  const handoverPrompt = `take over the work\n\nTake over from session ${target.sessionId}. Read the old session's transcript with tumpel_transcript_read.`;
  const offers = [await host.next("TurnOffer"), await host.next("TurnOffer")];
  const cronOffer = offers.find((offer) => offer.prompt === "run the cron prompt");
  const handoverOffer = offers.find((offer) => offer.prompt === handoverPrompt);
  assert.ok(cronOffer);
  assert.ok(handoverOffer);

  const cronSession = await world.session(cronOffer.sessionId);
  assert.deepEqual(cronSession.startedBy, {
    kind: "Trigger",
    triggerId: cron.trigger.triggerId,
    deliveryId: dueAt,
  });
  const handoverSession = await world.session(handoverOffer.sessionId);
  assert.deepEqual(handoverSession.tags, ["crew:a", "crew:z"]);
  assert.deepEqual(handoverSession.startedBy, {
    kind: "Trigger",
    triggerId: handover.trigger.triggerId,
    deliveryId: dueAt,
  });
  const targetAfter = await world.session(target.sessionId);
  assert.equal(targetAfter.lastTurn.prompt, "wake the running session");
  assert.equal(targetAfter.lastTurn.state, "Offered");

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

  await world.tick(1_000);
  const replayWritten = world.tenantRowsWritten();
  world.tenantStorage(TENANT_ID).alarmAt = Date.now();
  assert.equal(await world.alarmStep(), true);
  assert.equal(world.tenantRowsWritten() - replayWritten, 0);
  assert.equal(host.holds("TurnOffer"), false);
  const { trigger: cronReplayed } = GetTriggerResultSchema.parse(
    await world.call("getTrigger", { tenantId: TENANT_ID, triggerId: cron.trigger.triggerId }),
  );
  assert.ok(cronReplayed);
  assert.deepEqual(ScheduleTriggerSourceSchema.parse(cronReplayed.source), cronSource);
});

test("a scheduled start queues on a full host and runs under its origin when capacity frees", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const { offer: running } = await startBox(world, host, personaId, "fill the host", "Warm");
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await host.beats();
  const now = Date.now();
  const dueAt = new Date(now + MINUTE).toISOString();
  const { created } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      trigger: {
        name: "queued-start",
        source: {
          kind: "Schedule",
          when: { kind: "At", at: dueAt },
          repository: "https://github.com/acme/app",
        },
        personaId,
        model: "opus",
        prompt: "run after capacity frees",
      },
      principalId: PRINCIPAL_ID,
      now,
    }),
  );
  assert.equal(created.kind, "Created");
  if (created.kind !== "Created") throw new Error("the schedule did not arm");

  await world.tick(MINUTE);
  assert.equal(await world.alarmStep(), true);
  assert.equal(host.holds("TurnOffer"), false);
  const listed = await world.fetch(
    world.owner,
    "GET",
    `/v1/sessions?limit=50&state=Queued&triggerId=${created.trigger.triggerId}`,
  );
  assert.equal(listed.status, 200);
  const [queued] = SessionPageSchema.parse(await listed.json()).items;
  assert.ok(queued);
  assert.equal(queued.state, "Queued");
  assert.equal((await world.turn(queued.lastTurn.turnId)).prompt, "run after capacity frees");
  assert.deepEqual(queued.startedBy, {
    kind: "Trigger",
    triggerId: created.trigger.triggerId,
    deliveryId: dueAt,
  });

  await host.finishes(running);
  await host.dropsIdleBox(running);
  host.report({ memoryHeldMib: 0 });
  await world.settle();
  const offer = host.takeOffer();
  assert.equal(offer.sessionId, queued.sessionId);
  assert.equal(offer.turnId, queued.lastTurnId);
  assert.equal(offer.prompt, "run after capacity frees");
  assert.deepEqual((await world.session(offer.sessionId)).startedBy, queued.startedBy);
  assert.equal(host.holds("TurnOffer"), false);
});

test("a refused At schedule wakes its live event subscriber without another tenant request", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const personaId = await mcpPersona(world);
  const now = Date.now();
  const dueAt = new Date(now + MINUTE).toISOString();
  const { created } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      trigger: {
        name: "refused-at",
        source: {
          kind: "Schedule",
          when: { kind: "At", at: dueAt },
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

  const socket = openSocket(`${world.origin.replace(/^http/, "ws")}/v1/events?event=TriggerStartRefused`, {
    headers: { authorization: `Bearer ${world.owner.token}` },
  });
  const received: unknown[] = [];
  socket.on("message", (data) => received.push(JSON.parse(String(data))));
  await once(socket, "open");
  await world.settle();
  assert.deepEqual(received, []);

  await world.tick(MINUTE);
  assert.equal(await world.alarmStep(), true);
  await world.until(
    "the schedule refusal to reach its live subscriber",
    () => received.length,
    (count) => count === 1,
  );
  assert.equal(received.length, 1);
  const event = z
    .object({
      event: z.literal("TriggerStartRefused"),
      triggerId: z.string(),
      deliveryId: z.string(),
      refusal: TriggerStartRefusalSchema,
    })
    .parse(received[0]);
  assert.equal(event.triggerId, created.trigger.triggerId);
  assert.equal(event.deliveryId, dueAt);
  assert.equal(event.refusal.code, "NotFound");
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, null);
});

test("a Cron edit cannot pin its delivered due, and an older replay preserves the newer last run", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const now = Date.now();
  const dueAt = new Date(now + MINUTE).toISOString();
  const { created } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      trigger: {
        name: "edited-cron",
        source: {
          kind: "Schedule",
          when: { kind: "Cron", expression: "* * * * *", timeZone: "UTC" },
          repository: "https://github.com/acme/app",
        },
        personaId,
        model: "opus",
        prompt: "run before the edit",
      },
      principalId: PRINCIPAL_ID,
      now,
    }),
  );
  assert.equal(created.kind, "Created");
  if (created.kind !== "Created") throw new Error("the schedule did not arm");

  const held = world.holdTenantCall("readPersonaSecretKeys");
  const editing = request(`${world.origin}/v1/triggers/${created.trigger.triggerId}`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${world.owner.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      source: {
        kind: "Schedule",
        when: { kind: "Cron", expression: "* * * * *", timeZone: "UTC" },
        repository: "https://github.com/acme/app",
      },
      prompt: "run after the edit",
    }),
  });
  try {
    const answeredEarly = await Promise.race([held.reached.then(() => null), editing]);
    if (answeredEarly !== null) {
      assert.fail(`the trigger edit answered ${answeredEarly.status} before reading persona secret keys`);
    }
    mock.timers.tick(MINUTE);
    assert.equal(await world.alarmFire(), true);
  } finally {
    held.release();
  }
  const edited = await editing;
  await world.settle();
  assert.equal(edited.status, 200, await edited.clone().text());
  assert.equal(host.takeOffer().prompt, "run before the edit");
  const editedSource = ScheduleTriggerSourceSchema.parse(TriggerSchema.parse(await edited.json()).source);
  const nextDueAt = new Date(Date.parse(dueAt) + MINUTE).toISOString();
  assert.deepEqual(editedSource.state, { kind: "Armed", nextRunAt: nextDueAt });
  assert.deepEqual(editedSource.lastRun, { kind: "Ran", dueAt, firedAt: dueAt });

  await world.tick(MINUTE);
  assert.equal(await world.alarmStep(), true);
  assert.equal((await host.next("TurnOffer")).prompt, "run after the edit");
  const { trigger: secondRun } = GetTriggerResultSchema.parse(
    await world.call("getTrigger", { tenantId: TENANT_ID, triggerId: created.trigger.triggerId }),
  );
  assert.ok(secondRun);
  const secondSource = ScheduleTriggerSourceSchema.parse(secondRun.source);
  const followingDueAt = new Date(Date.parse(nextDueAt) + MINUTE).toISOString();
  assert.deepEqual(secondSource.state, { kind: "Armed", nextRunAt: followingDueAt });
  assert.deepEqual(secondSource.lastRun, { kind: "Ran", dueAt: nextDueAt, firedAt: nextDueAt });

  await world.tick(1_000);
  const sql = world.tenantSql();
  sql.exec("DELETE FROM trigger_schedule_dues WHERE trigger_id = ?", created.trigger.triggerId);
  sql.exec("INSERT INTO trigger_schedule_dues (trigger_id, due_at) VALUES (?, ?)", created.trigger.triggerId, dueAt);
  world.tenantStorage(TENANT_ID).alarmAt = Date.now();
  assert.equal(await world.alarmStep(), true);
  assert.equal(host.holds("TurnOffer"), false);
  const { trigger } = GetTriggerResultSchema.parse(
    await world.call("getTrigger", { tenantId: TENANT_ID, triggerId: created.trigger.triggerId }),
  );
  assert.ok(trigger);
  const replayedSource = ScheduleTriggerSourceSchema.parse(trigger.source);
  assert.deepEqual(replayedSource.state, { kind: "Armed", nextRunAt: followingDueAt });
  assert.deepEqual(replayedSource.lastRun, secondSource.lastRun);
});

test("an older targeted Cron replay sends nothing and preserves the newer last run", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const { session: target } = await startBox(world, host, personaId, "hold the targeted work", "Warm");
  const now = Date.now();
  const dueAt = new Date(now + MINUTE).toISOString();
  const { created } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      trigger: {
        name: "targeted-cron",
        source: { kind: "Schedule", when: { kind: "Cron", expression: "* * * * *", timeZone: "UTC" } },
        personaId,
        model: "opus",
        prompt: "send the scheduled turn",
        sessionId: target.sessionId,
      },
      principalId: PRINCIPAL_ID,
      now,
    }),
  );
  assert.equal(created.kind, "Created");
  if (created.kind !== "Created") throw new Error("the schedule did not arm");

  await world.tick(MINUTE);
  assert.equal(await world.alarmStep(), true);
  const first = await world.session(target.sessionId);
  await world.tick(MINUTE);
  assert.equal(await world.alarmStep(), true);
  const second = await world.session(target.sessionId);
  assert.notEqual(second.lastTurnId, first.lastTurnId);
  const secondDueAt = new Date(Date.parse(dueAt) + MINUTE).toISOString();
  const nextDueAt = new Date(Date.parse(secondDueAt) + MINUTE).toISOString();
  const { trigger: secondRun } = GetTriggerResultSchema.parse(
    await world.call("getTrigger", { tenantId: TENANT_ID, triggerId: created.trigger.triggerId }),
  );
  assert.ok(secondRun);
  const secondSource = ScheduleTriggerSourceSchema.parse(secondRun.source);
  assert.deepEqual(secondSource.state, { kind: "Armed", nextRunAt: nextDueAt });
  assert.deepEqual(secondSource.lastRun, { kind: "Ran", dueAt: secondDueAt, firedAt: secondDueAt });

  await world.tick(1_000);
  const sql = world.tenantSql();
  sql.exec("DELETE FROM trigger_schedule_dues WHERE trigger_id = ?", created.trigger.triggerId);
  sql.exec("INSERT INTO trigger_schedule_dues (trigger_id, due_at) VALUES (?, ?)", created.trigger.triggerId, dueAt);
  world.tenantStorage(TENANT_ID).alarmAt = Date.now();
  assert.equal(await world.alarmStep(), true);
  assert.equal((await world.session(target.sessionId)).lastTurnId, second.lastTurnId);
  const { trigger: replayed } = GetTriggerResultSchema.parse(
    await world.call("getTrigger", { tenantId: TENANT_ID, triggerId: created.trigger.triggerId }),
  );
  assert.ok(replayed);
  assert.deepEqual(ScheduleTriggerSourceSchema.parse(replayed.source), secondSource);
});

test("a trigger that changes source during an earlier fire does not abort the alarm", async (t) => {
  const world = await World.open({ start: Date.parse("2026-11-21T12:00:00Z") });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const now = Date.now();
  const { created: first } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      trigger: {
        name: "first-at",
        source: {
          kind: "Schedule",
          when: { kind: "At", at: new Date(now + MINUTE).toISOString() },
          repository: "https://github.com/acme/app",
        },
        personaId,
        model: "opus",
        prompt: "the first scheduled start",
      },
      principalId: PRINCIPAL_ID,
      now,
    }),
  );
  assert.equal(first.kind, "Created");
  const { created: second } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      trigger: {
        name: "second-at",
        source: {
          kind: "Schedule",
          when: { kind: "At", at: new Date(now + 2 * MINUTE).toISOString() },
          repository: "https://github.com/acme/app",
        },
        personaId,
        model: "opus",
        prompt: "the second scheduled start",
      },
      principalId: PRINCIPAL_ID,
      now,
    }),
  );
  assert.equal(second.kind, "Created");
  if (first.kind !== "Created" || second.kind !== "Created") throw new Error("the schedules did not arm");

  const held = world.releases.holdsRead("current.json");
  await world.tick(2 * MINUTE);
  const firing = world.alarmStep();
  try {
    const finishedEarly = await Promise.race([held.reached.then(() => null), firing]);
    if (finishedEarly !== null) {
      assert.fail(`the alarm finished (${String(finishedEarly)}) before reading current.json`);
    }
    const edited = await world.fetch(
      world.owner,
      "PATCH",
      `/v1/triggers/${second.trigger.triggerId}`,
      JSON.stringify({ source: { kind: "GitHub", event: "status", conditions: [] } }),
    );
    assert.equal(edited.status, 200, await edited.clone().text());
  } finally {
    held.release();
  }
  assert.equal(await firing, true);
  assert.equal((await host.next("TurnOffer")).prompt, "the first scheduled start");
  assert.equal(host.holds("TurnOffer"), false);
  const { trigger } = GetTriggerResultSchema.parse(
    await world.call("getTrigger", { tenantId: TENANT_ID, triggerId: second.trigger.triggerId }),
  );
  assert.ok(trigger);
  assert.equal(trigger.source.kind, "GitHub");
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, null);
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
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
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

test("a failed target records one refusal and deletes its Cron schedule without a replay", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const { session: target, offer } = await startBox(world, host, personaId, "fail this target", "Warm");
  const now = Date.now();
  const dueAt = new Date(now + MINUTE).toISOString();
  const { created } = CreateTriggerResultSchema.parse(
    await world.call("createTrigger", {
      tenantId: TENANT_ID,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      trigger: {
        name: "failed-target",
        source: { kind: "Schedule", when: { kind: "Cron", expression: "* * * * *", timeZone: "UTC" } },
        personaId,
        model: "opus",
        prompt: "send to a failed target",
        sessionId: target.sessionId,
      },
      principalId: PRINCIPAL_ID,
      now,
    }),
  );
  assert.equal(created.kind, "Created");
  if (created.kind !== "Created") throw new Error("the schedule did not arm");
  await host.says({
    type: "TurnRepositoryCloneFailed",
    turnId: offer.turnId,
    cause: "Refused",
    detail: "git reported: repository not found",
    failedAt: new Date().toISOString(),
  });
  await world.settle();
  assert.equal((await world.session(target.sessionId)).state, "Failed");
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
  assert.equal(event.refusal.code, "SessionFailed");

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
