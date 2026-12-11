import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ArmedScheduleSchema,
  ConfigPlanSchema,
  PausedScheduleSchema,
  ProblemSchema,
  ScheduleTriggerSourceSchema,
  TriggerSchema,
} from "@tumpel/schemas";
import { World } from "./harness/world.ts";

const SECRET = "sk-ant-schedule-config-test";
const REPOSITORY = "https://github.com/acme/app";

const baseConfig = (triggers: unknown[]) => ({
  personas: [
    {
      name: "Watcher",
      harness: "ClaudeCode",
      secretSetName: "prod",
      connectorNames: [],
      files: [],
    },
  ],
  secretSets: [
    {
      name: "prod",
      secrets: [
        {
          kind: "ApiKey",
          name: "ANTHROPIC_API_KEY",
          provider: "Anthropic",
          valueFrom: { env: "TUMPEL_E2E_ANTHROPIC_KEY" },
        },
      ],
    },
  ],
  harnessPins: [],
  hosts: [],
  triggers,
});

const cronTrigger = (expression: string, prompt: string) => ({
  name: "morning-briefing",
  source: {
    kind: "Schedule",
    when: { kind: "Cron", expression, timeZone: "UTC" },
    repository: REPOSITORY,
  },
  personaName: "Watcher",
  model: "opus",
  prompt,
});

test("config plan and apply create, change while preserving pause state, and delete a Cron trigger", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { tenantId, bearer } = await world.signUp("Schedule Config", "schedule-config@example.test");

  const plan = async (config: unknown) => {
    const response = await world.postJson(
      "/v1/tenant-config/plan",
      { config, files: [], secretValues: [], expiryValues: [] },
      bearer,
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return ConfigPlanSchema.parse(JSON.parse(text)).changes;
  };

  const apply = async (config: unknown, secretValues: { env: string; value: string }[] = []) => {
    const response = await world.postJson(
      "/v1/tenant-config/apply",
      { config, files: [], secretValues, expiryValues: [] },
      bearer,
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return ConfigPlanSchema.parse(JSON.parse(text)).changes;
  };

  const listTriggers = async () => {
    const response = await world.request("/v1/triggers", { headers: bearer });
    assert.equal(response.status, 200);
    return TriggerSchema.array().parse(await response.json());
  };

  const first = baseConfig([cronTrigger("0 7 * * *", "Plan the day")]);
  const plannedCreate = await plan(first);
  assert.ok(
    plannedCreate.some(
      (change) => change.action === "Create" && change.resource === "Trigger" && change.name === "morning-briefing",
    ),
  );

  const createdChanges = await apply(first, [{ env: "TUMPEL_E2E_ANTHROPIC_KEY", value: SECRET }]);
  assert.ok(
    createdChanges.some(
      (change) => change.action === "Create" && change.resource === "Trigger" && change.name === "morning-briefing",
    ),
  );
  assert.deepEqual(await plan(first), []);

  const [created] = await listTriggers();
  assert.ok(created);
  const createdSource = ScheduleTriggerSourceSchema.parse(created.source);
  assert.deepEqual(createdSource.when, { kind: "Cron", expression: "0 7 * * *", timeZone: "UTC" });
  assert.equal(createdSource.repository, REPOSITORY);
  const createdArmed = ArmedScheduleSchema.parse(createdSource.state);
  assert.equal(createdArmed.nextRunAt, "2026-11-22T07:00:00.000Z");
  assert.equal(world.tenantStorage(tenantId).alarmAt, Date.parse(createdArmed.nextRunAt));
  assert.equal(
    await world.db.prepare("SELECT 1 FROM trigger_routes WHERE trigger_id = ?").bind(created.triggerId).first(),
    null,
  );

  const pausedResponse = await world.request(`/v1/triggers/${created.triggerId}/pause`, {
    method: "POST",
    headers: bearer,
  });
  assert.equal(pausedResponse.status, 200, await pausedResponse.clone().text());
  const paused = TriggerSchema.parse(await pausedResponse.json());
  const pausedState = PausedScheduleSchema.parse(ScheduleTriggerSourceSchema.parse(paused.source).state);
  assert.equal(world.tenantStorage(tenantId).alarmAt, null);

  assert.deepEqual(await plan(first), []);

  const changedWhilePaused = baseConfig([cronTrigger("30 9 * * *", "Plan the morning")]);
  assert.deepEqual(
    (await plan(changedWhilePaused)).map((change) => [change.action, change.resource, change.name]),
    [["Update", "Trigger", "morning-briefing"]],
  );
  assert.deepEqual(
    (await apply(changedWhilePaused)).map((change) => [change.action, change.resource, change.name]),
    [["Update", "Trigger", "morning-briefing"]],
  );
  assert.deepEqual(await plan(changedWhilePaused), []);

  const [stillPaused] = await listTriggers();
  assert.ok(stillPaused);
  assert.equal(stillPaused.triggerId, created.triggerId);
  assert.equal(stillPaused.prompt, "Plan the morning");
  const stillPausedSource = ScheduleTriggerSourceSchema.parse(stillPaused.source);
  assert.deepEqual(stillPausedSource.when, { kind: "Cron", expression: "30 9 * * *", timeZone: "UTC" });
  assert.deepEqual(stillPausedSource.state, pausedState);
  assert.equal(world.tenantStorage(tenantId).alarmAt, null);

  const resumedResponse = await world.request(`/v1/triggers/${created.triggerId}/resume`, {
    method: "POST",
    headers: bearer,
  });
  assert.equal(resumedResponse.status, 200, await resumedResponse.clone().text());
  const resumed = TriggerSchema.parse(await resumedResponse.json());
  const resumedArmed = ArmedScheduleSchema.parse(ScheduleTriggerSourceSchema.parse(resumed.source).state);
  assert.equal(resumedArmed.nextRunAt, "2026-11-22T09:30:00.000Z");
  assert.equal(world.tenantStorage(tenantId).alarmAt, Date.parse(resumedArmed.nextRunAt));

  const changedWhileArmed = baseConfig([cronTrigger("15 12 * * *", "Check midday progress")]);
  assert.deepEqual(
    (await apply(changedWhileArmed)).map((change) => [change.action, change.resource, change.name]),
    [["Update", "Trigger", "morning-briefing"]],
  );
  const [reArmed] = await listTriggers();
  assert.ok(reArmed);
  const reArmedSource = ScheduleTriggerSourceSchema.parse(reArmed.source);
  assert.deepEqual(reArmedSource.when, { kind: "Cron", expression: "15 12 * * *", timeZone: "UTC" });
  const reArmedState = ArmedScheduleSchema.parse(reArmedSource.state);
  assert.equal(reArmedState.nextRunAt, "2026-11-21T12:15:00.000Z");
  assert.equal(world.tenantStorage(tenantId).alarmAt, Date.parse(reArmedState.nextRunAt));

  const invalid = baseConfig([
    {
      name: "morning-briefing",
      source: { kind: "Schedule", when: { kind: "Cron", expression: "0 7 * * *", timeZone: "UTC" } },
      personaName: "Watcher",
      model: "opus",
      prompt: "Missing repository",
    },
  ]);
  const refused = await world.postJson(
    "/v1/tenant-config/apply",
    { config: invalid, files: [], secretValues: [], expiryValues: [] },
    bearer,
  );
  assert.equal(refused.status, 422);
  assert.match(ProblemSchema.parse(await refused.json()).detail, /needs a repository/);
  assert.deepEqual(await listTriggers(), [reArmed]);

  const removed = baseConfig([]);
  assert.deepEqual(
    (await plan(removed)).map((change) => [change.action, change.resource, change.name]),
    [["Delete", "Trigger", "morning-briefing"]],
  );
  assert.deepEqual(
    (await apply(removed)).map((change) => [change.action, change.resource, change.name]),
    [["Delete", "Trigger", "morning-briefing"]],
  );
  assert.deepEqual(await listTriggers(), []);
  assert.equal(world.tenantStorage(tenantId).alarmAt, null);
});

test("switching a GitHub trigger to a Cron trigger via config apply drops its webhook route", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { tenantId, bearer } = await world.signUp("Switch Trigger", "switch-trigger@example.test");

  const apply = async (config: unknown, secretValues: { env: string; value: string }[] = []) => {
    const response = await world.postJson(
      "/v1/tenant-config/apply",
      { config, files: [], secretValues, expiryValues: [] },
      bearer,
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return ConfigPlanSchema.parse(JSON.parse(text)).changes;
  };

  const github = baseConfig([
    {
      name: "morning-briefing",
      source: { kind: "GitHub", event: "status", conditions: [] },
      personaName: "Watcher",
      model: "opus",
      prompt: "Check status",
    },
  ]);
  await apply(github, [{ env: "TUMPEL_E2E_ANTHROPIC_KEY", value: SECRET }]);
  const listed = TriggerSchema.array().parse(await (await world.request("/v1/triggers", { headers: bearer })).json());
  const [created] = listed;
  assert.ok(created);
  assert.notEqual(
    await world.db.prepare("SELECT 1 FROM trigger_routes WHERE trigger_id = ?").bind(created.triggerId).first(),
    null,
  );

  const schedule = baseConfig([cronTrigger("0 7 * * *", "Plan the day")]);
  assert.deepEqual(
    (await apply(schedule)).map((change) => [change.action, change.resource, change.name]),
    [["Update", "Trigger", "morning-briefing"]],
  );
  assert.equal(
    await world.db.prepare("SELECT 1 FROM trigger_routes WHERE trigger_id = ?").bind(created.triggerId).first(),
    null,
  );
  assert.equal(world.tenantStorage(tenantId).alarmAt, Date.parse("2026-11-22T07:00:00.000Z"));
});
