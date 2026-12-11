import assert from "node:assert/strict";
import { test } from "node:test";
import { ArmedScheduleSchema, ScheduleTriggerSourceSchema, TriggerSchema } from "@tumpel/schemas";
import type { z } from "zod";
import { TENANT_ID, World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

const MINUTE = 60_000;
const SCHEDULE_FIRE_ROWS = 90;
type Trigger = z.infer<typeof TriggerSchema>;

test("an alarm fires Cron, At and handover schedules once and a repeated alarm writes nothing", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const original = await startBox(world, host, personaId, "hold the original work", "Warm", ["crew-alpha"]);
  const create = async (body: Record<string, unknown>): Promise<Trigger> => {
    const response = await world.fetch(world.owner, "POST", "/v1/triggers", JSON.stringify(body));
    assert.equal(response.status, 200, await response.clone().text());
    return TriggerSchema.parse(await response.json());
  };
  const cron = await create({
    name: "wake-up",
    source: { kind: "Schedule", when: { kind: "Cron", expression: "* * * * *", timeZone: "UTC" } },
    personaId,
    model: "opus",
    prompt: "cron wake-up",
    sessionId: original.session.sessionId,
  });
  const cronSource = ScheduleTriggerSourceSchema.parse(cron.source);
  const armed = ArmedScheduleSchema.parse(cronSource.state);
  const dueAt = armed.nextRunAt;
  assert.ok(Date.parse(dueAt) - Date.now() <= MINUTE);
  const plain = await create({
    name: "plain-start",
    source: {
      kind: "Schedule",
      when: { kind: "At", at: dueAt },
      repository: "https://github.com/acme/app",
    },
    personaId,
    model: "opus",
    prompt: "plain scheduled start",
  });
  const handover = await create({
    name: "handover",
    source: {
      kind: "Schedule",
      when: { kind: "At", at: dueAt },
      repository: "https://github.com/acme/app",
    },
    personaId,
    model: "opus",
    prompt: "take over the original work",
    handover: { sessionId: original.session.sessionId },
  });

  const before = world.tenantRowsWritten();
  await world.tick(Date.parse(dueAt) - Date.now());
  assert.equal(await world.alarmStep(TENANT_ID), true);
  const written = world.tenantRowsWritten() - before;
  assert.ok(written <= SCHEDULE_FIRE_ROWS, `three schedule fires wrote ${written} rows`);

  const offers = [await host.next("TurnOffer"), await host.next("TurnOffer")];
  const started = await Promise.all(offers.map((offer) => world.session(offer.sessionId)));
  const plainStarted = started.find(
    (session) => session.startedBy.kind === "Trigger" && session.startedBy.triggerId === plain.triggerId,
  );
  const handedOver = started.find(
    (session) => session.startedBy.kind === "Trigger" && session.startedBy.triggerId === handover.triggerId,
  );
  assert.ok(plainStarted);
  assert.ok(handedOver);
  assert.deepEqual(plainStarted.startedBy, { kind: "Trigger", triggerId: plain.triggerId, deliveryId: dueAt });
  assert.equal(plainStarted.lastTurn.prompt, "plain scheduled start");
  assert.deepEqual(handedOver.startedBy, { kind: "Trigger", triggerId: handover.triggerId, deliveryId: dueAt });
  assert.equal(
    handedOver.lastTurn.prompt,
    `take over the original work\n\nThis session hands over from session ${original.session.sessionId}; read its transcript with tumpel_transcript_read before continuing.`,
  );
  assert.deepEqual(handedOver.tags, ["crew-alpha"]);
  assert.deepEqual(handedOver.principalId, plainStarted.principalId);

  const wakeUps = world
    .tenantSql()
    .exec("SELECT prompt FROM turns WHERE session_id = ? AND prompt = 'cron wake-up'", original.session.sessionId)
    .toArray();
  assert.equal(wakeUps.length, 1);
  const currentResponse = await world.fetch(world.owner, "GET", `/v1/triggers/${cron.triggerId}`);
  const current = TriggerSchema.parse(await currentResponse.json());
  const currentSource = ScheduleTriggerSourceSchema.parse(current.source);
  const next = ArmedScheduleSchema.parse(currentSource.state);
  assert.ok(Date.parse(next.nextRunAt) > Date.now());
  assert.deepEqual(currentSource.lastRun, {
    kind: "Ran",
    dueAt,
    firedAt: new Date(Date.parse(dueAt)).toISOString(),
  });
  assert.equal(world.tenantStorage(TENANT_ID).alarmAt, Date.parse(next.nextRunAt));
  for (const trigger of [plain, handover]) {
    const gone = await world.fetch(world.owner, "GET", `/v1/triggers/${trigger.triggerId}`);
    assert.equal(gone.status, 404);
  }

  world.tenantStorage(TENANT_ID).alarmAt = Date.now();
  const repeated = world.tenantRowsWritten();
  assert.equal(await world.alarmStep(TENANT_ID), true);
  assert.equal(world.tenantRowsWritten(), repeated);
  assert.equal(host.holds("TurnOffer"), false);
  const repeatedWakeUps = world
    .tenantSql()
    .exec("SELECT prompt FROM turns WHERE session_id = ? AND prompt = 'cron wake-up'", original.session.sessionId)
    .toArray();
  assert.equal(repeatedWakeUps.length, 1);
});
