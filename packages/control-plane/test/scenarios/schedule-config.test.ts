import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ApplyConfigResultSchema,
  ArmedScheduleSchema,
  ConfigPlanSchema,
  PausedScheduleSchema,
  ProblemSchema,
  ScheduleTriggerSourceSchema,
  TriggerSchema,
  TriggerSummarySchema,
} from "@tumpel/schemas";
import { dropRoute } from "../../src/trigger-routes.ts";
import { listItems } from "../listed.ts";
import { World } from "./harness/world.ts";

const SECRET = "sk-ant-schedule-test";
const REPOSITORY = "https://github.com/acme/app";

const baseConfig = (triggers?: unknown[]) => ({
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
  ...(triggers === undefined ? {} : { triggers }),
});

const cronTrigger = (expression: string, prompt: string, name = "morning-briefing") => ({
  name,
  source: {
    kind: "Schedule" as const,
    when: { kind: "Cron" as const, expression, timeZone: "UTC" },
    repository: REPOSITORY,
  },
  personaName: "Watcher",
  model: "opus",
  prompt,
});

const githubTrigger = (name: string, prompt = "Check status") => ({
  name,
  source: { kind: "GitHub" as const, event: "status" as const, conditions: [] },
  personaName: "Watcher",
  model: "opus",
  prompt,
});

test("config plan and apply create, change while preserving pause and last run, ignore omitted triggers, and delete a Cron trigger", async (t) => {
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
    return listItems(TriggerSummarySchema).parse(await response.json());
  };

  const first = baseConfig([cronTrigger("5 11 * * *", "Plan the day")]);
  const plannedCreate = await plan(first);
  const createChange = plannedCreate.find(
    (change) => change.action === "Create" && change.resource === "Trigger" && change.name === "morning-briefing",
  );
  assert.ok(createChange);
  assert.equal(
    createChange.description,
    "create trigger morning-briefing on Schedule cron 5 11 * * * (UTC) starting persona Watcher",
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
  assert.deepEqual(createdSource.when, { kind: "Cron", expression: "5 11 * * *", timeZone: "UTC" });
  assert.equal(createdSource.repository, REPOSITORY);
  const createdArmed = ArmedScheduleSchema.parse(createdSource.state);
  assert.equal(createdArmed.nextRunAt, "2026-11-21T11:05:00.000Z");
  assert.equal(world.tenantStorage(tenantId).alarmAt, Date.parse(createdArmed.nextRunAt));
  assert.equal(
    await world.db.prepare("SELECT 1 FROM trigger_routes WHERE trigger_id = ?").bind(created.triggerId).first(),
    null,
  );

  await world.tick(Date.parse(createdArmed.nextRunAt) - Date.now());
  assert.equal(await world.alarmStep(tenantId), true);
  const [afterFire] = await listTriggers();
  assert.ok(afterFire);
  const lastRun = ScheduleTriggerSourceSchema.parse(afterFire.source).lastRun;
  assert.equal(lastRun.kind, "Ran");
  assert.equal(lastRun.dueAt, createdArmed.nextRunAt);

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
  const plannedUpdate = await plan(changedWhilePaused);
  assert.deepEqual(
    plannedUpdate.map((change) => [change.action, change.resource, change.name, change.description]),
    [
      [
        "Update",
        "Trigger",
        "morning-briefing",
        `update trigger morning-briefing (${created.triggerId}) on Schedule cron 30 9 * * * (UTC) starting persona Watcher`,
      ],
    ],
  );
  assert.deepEqual(
    (await apply(changedWhilePaused)).map((change) => [change.action, change.resource, change.name]),
    [["Update", "Trigger", "morning-briefing"]],
  );
  assert.deepEqual(await plan(changedWhilePaused), []);

  const [stillPaused] = await listTriggers();
  assert.ok(stillPaused);
  assert.equal(stillPaused.triggerId, created.triggerId);
  const stillPausedRead = TriggerSchema.parse(
    await (await world.request(`/v1/triggers/${stillPaused.triggerId}`, { headers: bearer })).json(),
  );
  assert.equal(stillPausedRead.prompt, "Plan the morning");
  const stillPausedSource = ScheduleTriggerSourceSchema.parse(stillPaused.source);
  assert.deepEqual(stillPausedSource.when, { kind: "Cron", expression: "30 9 * * *", timeZone: "UTC" });
  assert.deepEqual(stillPausedSource.state, pausedState);
  assert.deepEqual(stillPausedSource.lastRun, lastRun);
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

  const withoutTriggers = baseConfig();
  assert.deepEqual(await plan(withoutTriggers), []);
  assert.deepEqual(await apply(withoutTriggers), []);
  assert.deepEqual(await listTriggers(), [reArmed]);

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
  assert.equal(refused.status, 400);
  const refusal = ProblemSchema.parse(await refused.json());
  assert.equal(refusal.code, "InvalidRequest");
  assert.match(refusal.detail, /repository/);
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

test("config apply re-projects declared webhook routes and drops converted routes at the committed revision", async (t) => {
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

  await apply(baseConfig([githubTrigger("unchanged-gh"), githubTrigger("morning-briefing")]), [
    { env: "TUMPEL_E2E_ANTHROPIC_KEY", value: SECRET },
  ]);
  const listed = listItems(TriggerSummarySchema).parse(
    await (await world.request("/v1/triggers", { headers: bearer })).json(),
  );
  const unchanged = listed.find((trigger) => trigger.name === "unchanged-gh");
  const morning = listed.find((trigger) => trigger.name === "morning-briefing");
  assert.ok(unchanged);
  assert.ok(morning);
  assert.notEqual(
    await world.db.prepare("SELECT 1 FROM trigger_routes WHERE trigger_id = ?").bind(morning.triggerId).first(),
    null,
  );

  await world.db.prepare("DELETE FROM trigger_routes WHERE trigger_id = ?").bind(unchanged.triggerId).run();

  const switched = baseConfig([githubTrigger("unchanged-gh"), cronTrigger("0 7 * * *", "Plan the day")]);
  assert.deepEqual(
    (await apply(switched)).map((change) => [change.action, change.resource, change.name]),
    [["Update", "Trigger", "morning-briefing"]],
  );
  assert.equal(
    await world.db.prepare("SELECT 1 FROM trigger_routes WHERE trigger_id = ?").bind(morning.triggerId).first(),
    null,
  );
  assert.equal(world.tenantStorage(tenantId).alarmAt, Date.parse("2026-11-22T07:00:00.000Z"));
  assert.notEqual(
    await world.db.prepare("SELECT 1 FROM trigger_routes WHERE trigger_id = ?").bind(unchanged.triggerId).first(),
    null,
  );

  const backToGitHub = await world.request(`/v1/triggers/${morning.triggerId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", ...bearer },
    body: JSON.stringify({ source: { kind: "GitHub", event: "status", conditions: [] } }),
  });
  assert.equal(backToGitHub.status, 200, await backToGitHub.clone().text());

  const { applied } = ApplyConfigResultSchema.parse(
    await world.callTenant(tenantId, "applyConfig", {
      tenantId,
      writes: [
        {
          kind: "UpdateTrigger",
          triggerId: morning.triggerId,
          trigger: cronTrigger("0 7 * * *", "Plan the day"),
          principalId: morning.principalId,
        },
      ],
      now: Date.now(),
    }),
  );
  assert.equal(applied.kind, "Applied");
  assert.deepEqual(applied.projectedTriggers, []);
  assert.equal(applied.droppedRoutes.length, 1);
  const dropped = applied.droppedRoutes[0];
  assert.ok(dropped);
  assert.equal(dropped.triggerId, morning.triggerId);
  assert.equal(typeof dropped.updatedAt, "number");

  const concurrentGitHub = await world.request(`/v1/triggers/${morning.triggerId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", ...bearer },
    body: JSON.stringify({ source: { kind: "GitHub", event: "push", conditions: [] } }),
  });
  assert.equal(concurrentGitHub.status, 200, await concurrentGitHub.clone().text());
  const liveGitHub = TriggerSchema.parse(await concurrentGitHub.json());
  assert.ok(liveGitHub.updatedAt > (dropped.updatedAt ?? 0));

  await dropRoute(
    world.db as unknown as Parameters<typeof dropRoute>[0],
    tenantId,
    dropped.triggerId,
    dropped.updatedAt,
  );
  const keptRoute = await world.db
    .prepare("SELECT event, updated_at FROM trigger_routes WHERE trigger_id = ?")
    .bind(morning.triggerId)
    .first();
  assert.deepEqual(JSON.parse(JSON.stringify(keptRoute)), { event: "push", updated_at: liveGitHub.updatedAt });
});
