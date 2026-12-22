import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { migrateDurableObject } from "../src/durable-migrate.ts";
import {
  EventPageSchema,
  PrebuildDetailsSchema,
  SessionDetailsSchema,
  SubscriptionDetailsSchema,
  TurnDetailsSchema,
} from "../src/tenant-records.ts";
import { WakeScheduleDetailsSchema, WakeTriggerDetailsSchema } from "../src/wake-records.ts";

const migrations = new URL("../migrations/tenant/", import.meta.url);
const COPY = "0163_tenant_records.sql";

const databaseBefore = (migration: string): DatabaseSync => {
  const db = new DatabaseSync(":memory:");
  const files = readdirSync(migrations).filter((name) => name.endsWith(".sql") && name < migration);
  for (const file of files.sort()) db.exec(readFileSync(new URL(file, migrations), "utf8"));
  return db;
};

const copy = (db: DatabaseSync): void => db.exec(readFileSync(new URL(COPY, migrations), "utf8"));

const read = (db: DatabaseSync, query: string): string[] =>
  db
    .prepare(query)
    .all()
    .map((row) => JSON.stringify(Object.values(row)))
    .sort();

const tableDump = (db: DatabaseSync, tables: string[]): Map<string, string[]> =>
  new Map(tables.map((table) => [table, read(db, `SELECT * FROM "${table}"`)]));

const tablesOf = (db: DatabaseSync): string[] =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map(({ name }) => String(name));

const session = (path: string): string => `session_records r, json_each(r.details, '$.${path}') e`;
const turn = (path: string): string => `turn_records r, json_each(r.details, '$.${path}') e`;
const subscription = (path: string): string => `subscription_records r, json_each(r.details, '$.${path}') e`;
const at = (path: string): string => `json_extract(r.details, '$.${path}')`;
const item = (path: string): string => `json_extract(e.value, '$.${path}')`;
const pause = (kind: string): string =>
  `FROM subscription_records r WHERE state = 'Paused' AND ${at("pause.reason.kind")} = '${kind}'`;
const wakes = `(SELECT trigger_id, session_id, name, source, event, created_at, updated_at, details FROM wake_triggers
  UNION ALL SELECT trigger_id, session_id, name, 'Schedule', '', created_at, updated_at, details FROM wake_schedules) r`;

const replaced: Record<string, { was?: string; now: string }> = {
  sessions: {
    was: `SELECT session_id, name, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model,
      model_source, state, last_line_seq, endpoint, created_at, updated_at FROM sessions`,
    now: `SELECT session_id, ${at("name")}, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model,
      ${at("modelSource")}, state, last_line_seq, ${at("endpoint")}, created_at, updated_at FROM session_records r`,
  },
  session_box_memory: {
    was: `SELECT s.session_id, coalesce(m.box_memory_mib, s.box_memory_mib)
      FROM sessions s LEFT JOIN session_box_memory m USING (session_id)`,
    now: "SELECT session_id, box_memory_mib FROM session_records",
  },
  session_box_disk: {
    was: `SELECT s.session_id, coalesce(d.box_disk_mib, s.box_disk_mib)
      FROM sessions s LEFT JOIN session_box_disk d USING (session_id)`,
    now: "SELECT session_id, box_disk_mib FROM session_records",
  },
  session_box_retention: {
    was: `SELECT s.session_id, coalesce(k.box_retention, 'Auto')
      FROM sessions s LEFT JOIN session_box_retention k USING (session_id)`,
    now: `SELECT session_id, ${at("boxRetention")} FROM session_records r`,
  },
  suspended_disks: {
    now: `SELECT session_id, ${at("suspendedBox.boxId")}, retained_disk_bytes, ${at("suspendedBox.retainedAt")},
      ${at("suspendedBox.lastUsedAt")} FROM session_records r WHERE retained_disk_bytes > 0`,
  },
  session_issues: {
    now: `SELECT session_id, ${at("issue.issueNumber")}, ${at("issue.title")}, ${at("issue.htmlUrl")}, ${at("issue.branch")}
      FROM session_records r WHERE ${at("issue")} IS NOT NULL`,
  },
  session_origins: {
    now: `SELECT session_id, ${at("origin.sessionId")}, ${at("origin.turnId")} FROM session_records r
      WHERE ${at("origin")} IS NOT NULL`,
  },
  session_trigger_origins: {
    now: `SELECT r.session_id, f.trigger_id, f.delivery_id FROM session_records r JOIN trigger_firings f
      ON f.trigger_id = ${at("trigger.triggerId")} AND f.delivery_id = ${at("trigger.deliveryId")}`,
  },
  session_spine_items: {
    now: `SELECT session_id, ${at("spineItem")} FROM session_records r WHERE ${at("spineItem")} IS NOT NULL`,
  },
  session_failures: {
    now: `SELECT session_id, ${at("failure.reason")}, ${at("failure.detail")} FROM session_records r
      WHERE ${at("failure")} IS NOT NULL`,
  },
  box_suspends: {
    now: `SELECT session_id, ${at("suspendingBoxId")} FROM session_records r WHERE ${at("suspendingBoxId")} IS NOT NULL`,
  },
  person_stops: { now: `SELECT session_id FROM session_records r WHERE ${at("stoppedByPerson")}` },
  session_prebuild_opt_outs: { now: `SELECT session_id FROM session_records r WHERE ${at("prebuildOptOut")}` },
  session_prebuild_absences: {
    now: `SELECT session_id, ${at("prebuildAbsence.reason")}, ${at("prebuildAbsence.detail")}, ${at("prebuildAbsence.createdAt")}
      FROM session_records r WHERE ${at("prebuildAbsence")} IS NOT NULL`,
  },
  session_prebuild_boots: {
    now: `SELECT session_id, ${at("prebuildBoot.prebuildId")}, ${at("prebuildBoot.layerDigest")},
      ${at("prebuildBoot.keyInputDigest")} FROM session_records r WHERE ${at("prebuildBoot")} IS NOT NULL`,
  },
  session_prebuild_checkouts: {
    now: `SELECT session_id, ${at("checkoutDigest")} FROM session_records r WHERE ${at("checkoutDigest")} IS NOT NULL`,
  },
  session_prebuild_offers: {
    was: `SELECT session_id, turn_id, ${[
      "kind",
      "layer.prebuildId",
      "layer.layerDigest",
      "layer.keyInputDigest",
      "reason",
      "detail",
    ]
      .map((path) => `json_extract(choice, '$.${path}')`)
      .join(", ")} FROM session_prebuild_offers`,
    now: `SELECT session_id, turn_id, ${at("offeredBoot.kind")}, ${at("offeredBoot.layer.prebuildId")},
      ${at("offeredBoot.layer.layerDigest")}, ${at("offeredBoot.layer.keyInputDigest")}, ${at("offeredBoot.reason")},
      ${at("offeredBoot.detail")} FROM turn_records r WHERE ${at("offeredBoot")} IS NOT NULL`,
  },
  session_lifecycle_dues: {
    was: "SELECT session_id, updated_at FROM sessions WHERE session_id IN (SELECT session_id FROM session_lifecycle_dues)",
    now: "SELECT session_id, entered_at FROM session_records WHERE state = 'Idle'",
  },
  session_connectors: { now: `SELECT r.session_id, e.value FROM ${session("connectorIds")}` },
  recall_wakes: {
    now: `SELECT ${item("connectorId")}, ${item("seq")}, r.session_id, ${item("refusal")} FROM ${session("recallWakes")}`,
  },
  rate_limit_wakes: {
    now: `SELECT r.session_id, ${item("wakeAt")}, ${item("action")}, ${item("refusedAt")}, ${item("attempts")}
      FROM ${session("rateLimitWakes")}`,
  },
  rate_limit_wake_retries: {
    now: `SELECT r.session_id, ${item("wakeAt")}, ${item("dueAt")} FROM ${session("rateLimitWakes")}
      WHERE ${item("dueAt")} IS NOT NULL`,
  },
  snapshots: {
    now: `SELECT ${item("snapshotId")}, r.session_id, ${item("boxId")}, ${item("turnId")}, ${item("snapshotSeq")},
      ${item("storageKey")}, ${item("sizeBytes")}, ${item("createdAt")}, ${item("updatedAt")} FROM ${session("snapshots")}`,
  },
  snapshot_failures: {
    now: `SELECT ${item("snapshotId")}, r.session_id, ${item("turnId")}, ${item("snapshotSeq")}, ${item("reason")},
      ${item("detail")}, ${item("failedAt")}, ${item("createdAt")}, ${item("boxId")}, ${item("storageKey")}
      FROM ${session("snapshotFailures")}`,
  },
  stop_failures: {
    now: `SELECT ${item("stopFailureId")}, r.session_id, ${item("reason")}, ${item("detail")}, ${item("failedAt")},
      ${item("createdAt")} FROM ${session("stopFailures")}`,
  },
  session_tags: { now: "SELECT session_id, tag FROM session_record_tags" },
  turns: {
    was: `SELECT turn_id, session_id, host_id, box_id, prompt, state, line_count, unheld_heartbeats, created_at, updated_at,
      offer_sent FROM turns`,
    now: `SELECT turn_id, session_id, host_id, box_id, prompt, state, line_count, unheld_heartbeats, created_at, updated_at,
      CASE WHEN state = 'Failed' THEN ${at("failure.offered")} ELSE phase != 'Waiting' END FROM turn_records r`,
  },
  turn_failures: {
    now: `SELECT turn_id, session_id, ${at("failure.reason")}, ${at("failure.detail")}, ${at("failure.failedAt")},
      ${at("failure.createdAt")} FROM turn_records r WHERE state = 'Failed'`,
  },
  turn_resends: {
    now: `SELECT ${at("resend.turnId")}, session_id, ${at("resend.resendAt")}, ${at("resend.attempts")} FROM session_records r
      WHERE ${at("resend")} IS NOT NULL`,
  },
  turn_folds: { now: `SELECT e.value, r.turn_id FROM ${turn("foldedTurnIds")}` },
  turn_cancels: {
    was: `SELECT turn_id FROM turn_cancels JOIN turns USING (turn_id) JOIN sessions s USING (session_id)
      WHERE s.state != 'Archived'`,
    now: `SELECT turn_id FROM turn_records r WHERE is_open = 1 AND ${at("cancelRequested")}`,
  },
  turn_callers: { now: `SELECT turn_id, ${at("caller")} FROM turn_records r WHERE ${at("caller")} IS NOT NULL` },
  turn_goals: {
    was: "SELECT turn_id, goal FROM turn_goals",
    now: `SELECT turn_id, ${at("goal")} FROM turn_records r WHERE ${at("goal")} IS NOT NULL`,
  },
  turn_warnings: {
    was: "SELECT turn_id, warning FROM turn_warnings",
    now: `SELECT turn_id, ${at("warning")} FROM turn_records r WHERE ${at("warning")} IS NOT NULL`,
  },
  turn_models: {
    was: `SELECT t.turn_id, coalesce(m.model, s.model), coalesce(m.model_source, s.model_source)
      FROM turns t JOIN sessions s USING (session_id) LEFT JOIN turn_models m USING (turn_id)`,
    now: `SELECT turn_id, ${at("model")}, ${at("modelSource")} FROM turn_records r`,
  },
  turn_full_images: {
    was: "SELECT turn_id, guest_image_digest FROM turn_full_images",
    now: `SELECT turn_id, ${at("image.guestImageDigest")} FROM turn_records r WHERE ${at("image.kind")} = 'Full'`,
  },
  turn_layered_images: {
    was: "SELECT turn_id, base_image_digest, harness_layer_digest FROM turn_layered_images",
    now: `SELECT turn_id, ${at("image.baseImageDigest")}, ${at("image.harnessLayerDigest")} FROM turn_records r
      WHERE ${at("image.kind")} = 'Layered'`,
  },
  turn_trigger_origins: {
    now: `SELECT r.turn_id, f.trigger_id, f.delivery_id FROM turn_records r JOIN trigger_firings f
      ON f.trigger_id = ${at("trigger.triggerId")} AND f.delivery_id = ${at("trigger.deliveryId")}`,
  },
  credential_handovers: {
    now: `SELECT ${item("credentialHandoverId")}, r.turn_id, ${item("hostId")}, ${item("variableNames")}, ${item("createdAt")},
      ${item("repositoryCredentialSource")} FROM ${turn("handovers")}`,
  },
  credential_handover_holders: {
    now: `SELECT ${item("credentialHandoverId")}, ${item("holder.secretSetId")}, ${item("holder.memberName")},
      ${item("holder.memberUpdatedAt")}, ${item("holder.memberRevision")} FROM ${turn("handovers")}
      WHERE ${item("holder")} IS NOT NULL`,
  },
  snapshot_requests: {
    now: `SELECT ${item("snapshotId")}, r.session_id, ${item("boxId")}, r.turn_id, ${item("snapshotSeq")}, ${item("storageKey")},
      ${item("createdAt")} FROM ${turn("snapshotRequests")} WHERE r.is_open = 1`,
  },
  subscription_turns: {
    now: `SELECT turn_id, ${at("subscription.subscriptionId")}, ${at("subscription.composed")}, ${at("subscription.lastEventId")}
      FROM turn_records r WHERE ${at("subscription")} IS NOT NULL`,
  },
  subscription_idle_wake_turns: {
    now: `SELECT turn_id, ${at("idleWakeSubscriptionId")} FROM turn_records r WHERE ${at("idleWakeSubscriptionId")} IS NOT NULL`,
  },
  steers: { now: "SELECT steer_id, turn_id, prompt, created_at, delivered FROM turn_steers" },
  events: {
    now: `SELECT ${item("eventId")}, ${item("payload")}, ${item("createdAt")} FROM event_pages p, json_each(p.events) e
      WHERE ${item("eventId")} BETWEEN p.first_event_id AND p.last_event_id`,
  },
  event_sessions: {
    now: `SELECT ${item("eventId")}, ${item("sessionId")}, ${item("tags")} FROM event_pages p, json_each(p.events) e
      WHERE ${item("sessionId")} IS NOT NULL`,
  },
  subscriptions: {
    now: `SELECT subscription_id, session_id, prompt, goal, expires_at, cursor_event_id, created_at, updated_at,
      ${at("crewFailuresInARow")}, ${at("deliveryFailuresInARow")}, ${at("startRefusalsInARow")}, crew_id, ${at("spineItem")}
      FROM subscription_records r`,
  },
  subscription_events: { now: `SELECT r.subscription_id, e.value FROM ${subscription("events")}` },
  subscription_crew_tags: { now: "SELECT subscription_id, tag FROM subscription_record_tags" },
  subscription_actives: { now: "SELECT subscription_id FROM subscription_records WHERE state = 'Active'" },
  subscription_requested_pauses: {
    now: `SELECT subscription_id, ${at("pause.reason.message")}, ${at("pause.pausedAt")} ${pause("ByRequest")}`,
  },
  subscription_delivery_failed_pauses: {
    now: `SELECT subscription_id, ${at("pause.reason.turnId")}, ${at("pause.pausedAt")} ${pause("DeliveryFailed")}`,
  },
  subscription_credit_exhausted_pauses: {
    now: `SELECT subscription_id, ${at("pause.reason.turnId")}, ${at("pause.pausedAt")} ${pause("CreditExhausted")}`,
  },
  subscription_crew_failing_pauses: { now: `SELECT subscription_id, ${at("pause.pausedAt")} ${pause("CrewFailing")}` },
  subscription_starts_refused_pauses: {
    now: `SELECT subscription_id, ${at("pause.pausedAt")} ${pause("StartsRefused")}`,
  },
  subscription_ends: {
    now: `SELECT subscription_id, ${at("end.reason")}, ${at("end.endedAt")} FROM subscription_records r WHERE state = 'Ended'`,
  },
  subscription_idle_signals: {
    now: `SELECT subscription_id, ${at("idleSignalEventId")} FROM subscription_records r WHERE ${at("idleSignalEventId")} IS NOT NULL`,
  },
  subscription_room_signals: {
    now: `SELECT subscription_id, ${at("roomSignalEventId")} FROM subscription_records r WHERE ${at("roomSignalEventId")} IS NOT NULL`,
  },
  subscription_session_failures: {
    now: `SELECT subscription_id, ${at("sessionFailure.reason")}, ${at("sessionFailure.failureCount")},
      ${at("sessionFailure.updatedAt")} FROM subscription_records r WHERE ${at("sessionFailure")} IS NOT NULL`,
  },
  subscription_room_waits: {
    now: `SELECT subscription_id, ${at("roomWait.sized")} FROM subscription_records r WHERE ${at("roomWait")} IS NOT NULL`,
  },
  subscription_room_wait_hosts: { now: `SELECT r.subscription_id, e.value FROM ${subscription("roomWait.hostIds")}` },
  subscription_room_wait_sizes: {
    now: `SELECT r.subscription_id, ${item("architecture")}, ${item("boxMemoryMib")}, ${item("boxDiskMib")}
      FROM ${subscription("roomWait.sizes")}`,
  },
  trigger_session_targets: {
    now: `SELECT trigger_id, session_id FROM ${wakes} WHERE ${at("wakes")} IS NULL OR ${at("wakes")} = 'Session'`,
  },
  trigger_handovers: { now: `SELECT trigger_id, session_id FROM wake_schedules r WHERE ${at("wakes")} = 'Handover'` },
  trigger_armers: {
    now: `SELECT trigger_id, ${at("armedBySessionId")} FROM ${wakes} WHERE ${at("armedBySessionId")} IS NOT NULL`,
  },
  pending_discards: { now: "SELECT session_id, host_id, box_id FROM box_discards" },
  configuration_prebuilds: {
    now: `SELECT prebuild_id, prebuild_configuration_id, session_id, branch, head_sha, input_digest, guest_image_digest, state,
      started_by, started_at, created_at, updated_at FROM prebuild_records`,
  },
  configuration_prebuild_layers: {
    now: `SELECT prebuild_id, ${at("layer.storageKey")}, ${at("layer.layerDigest")}, ${at("layer.layerSizeBytes")},
      ${at("layer.finishedAt")} FROM prebuild_records r WHERE ${at("layer")} IS NOT NULL`,
  },
  configuration_prebuild_failures: {
    now: `SELECT prebuild_id, ${at("failure.phase")}, ${at("failure.detail")}, ${at("failure.fix")}, ${at("failure.finishedAt")}
      FROM prebuild_records r WHERE ${at("failure")} IS NOT NULL`,
  },
};

const wakeTriggerSources = {
  triggers: {
    was: `SELECT trigger_id, name, source, persona_id, CASE model_named WHEN 1 THEN model END, prompt, principal_id, created_at,
      updated_at FROM triggers WHERE name != 'nightly'`,
    now: `SELECT trigger_id, name, source, ${at("personaId")}, ${at("model")}, ${at("prompt")}, ${at("principalId")}, created_at,
      updated_at FROM ${wakes}`,
  },
  trigger_github_events: {
    was: "SELECT trigger_id, event FROM trigger_github_events WHERE event != 'push'",
    now: "SELECT trigger_id, event FROM wake_triggers WHERE source = 'GitHub'",
  },
  trigger_connector_events: {
    was: "SELECT * FROM trigger_connector_events",
    now: `SELECT trigger_id, ${at("connectorId")}, event FROM wake_triggers r WHERE source = 'Connector'`,
  },
  trigger_conditions: {
    was: "SELECT * FROM trigger_conditions",
    now: `SELECT r.trigger_id, ${item("position")}, ${item("field")}, ${item("value")}
      FROM wake_triggers r, json_each(r.details, '$.conditions') e`,
  },
  trigger_start_repositories: {
    was: "SELECT * FROM trigger_start_repositories",
    now: `SELECT trigger_id, ${at("repository")} FROM ${wakes} WHERE ${at("repository")} IS NOT NULL`,
  },
  trigger_at_schedules: {
    was: "SELECT * FROM trigger_at_schedules",
    now: `SELECT trigger_id, ${at("when.at")} FROM wake_schedules r WHERE ${at("when.kind")} = 'At'`,
  },
  trigger_cron_schedules: {
    was: "SELECT * FROM trigger_cron_schedules",
    now: `SELECT trigger_id, ${at("when.expression")}, ${at("when.timeZone")} FROM wake_schedules r WHERE ${at("when.kind")} = 'Cron'`,
  },
  trigger_schedule_dues: {
    was: "SELECT * FROM trigger_schedule_dues",
    now: "SELECT trigger_id, due_at FROM wake_schedules WHERE state = 'Armed'",
  },
  trigger_schedule_pauses: {
    was: "SELECT * FROM trigger_schedule_pauses",
    now: `SELECT trigger_id, ${at("pausedAt")} FROM wake_schedules r WHERE state = 'Paused'`,
  },
  trigger_schedule_last_runs: {
    was: "SELECT * FROM trigger_schedule_last_runs",
    now: `SELECT trigger_id, ${at("lastRun.dueAt")}, ${at("lastRun.firedAt")} FROM wake_schedules r WHERE ${at("lastRun")} IS NOT NULL`,
  },
  trigger_schedule_failures: {
    was: "SELECT * FROM trigger_schedule_failures",
    now: `SELECT trigger_id, ${at("failure.reason")}, ${at("failure.failureCount")}, ${at("failure.updatedAt")}
      FROM wake_schedules r WHERE ${at("failure")} IS NOT NULL`,
  },
};

test("the copy carries every value of the tables it replaces and leaves them as they were", () => {
  const db = databaseBefore(COPY);
  db.exec(readFileSync(new URL("./tenant-rows.sql", import.meta.url), "utf8"));
  const tables = tablesOf(db);
  const before = tableDump(db, tables);
  copy(db);

  assert.deepEqual(tableDump(db, tables), before);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  for (const [table, { was = `SELECT * FROM ${table}`, now }] of Object.entries({
    ...replaced,
    ...wakeTriggerSources,
  })) {
    assert.notEqual(before.get(table)?.length, 0, `${table} holds rows`);
    assert.deepEqual(read(db, now), read(db, was), table);
  }
  assert.deepEqual(
    read(db, "SELECT trigger_id, delivery_id FROM trigger_firings WHERE trigger_id = 'hook'"),
    read(db, "SELECT trigger_id, delivery_id FROM queued_start_deliveries"),
  );
});

test("the copy gives a session its turns in order, the open ones, and its newest turn that no other turn took over", () => {
  const db = databaseBefore(COPY);
  db.exec(readFileSync(new URL("./tenant-rows.sql", import.meta.url), "utf8"));
  copy(db);
  assert.deepEqual(
    read(
      db,
      `SELECT session_id, is_open, last_turn_id, last_turn_state, ${at("turnIds")}, ${at("openTurnIds")} FROM session_records r
        WHERE session_id IN ('running', 'idle', 'stopping', 'archived', 'archived with a turn')`,
    ),
    [
      '["archived with a turn",1,"w1","Open","[\\"w1\\"]","[\\"w1\\"]"]',
      '["archived",0,"a1","Completed","[\\"a1\\"]","[]"]',
      '["idle",1,"i1","Failed","[\\"i1\\",\\"i2\\",\\"i3\\"]","[]"]',
      '["running",1,"r2","Open","[\\"r1\\",\\"r3\\",\\"r2\\"]","[\\"r3\\",\\"r2\\"]"]',
      '["stopping",1,"t1","Failed","[\\"t1\\"]","[\\"t1\\"]"]',
    ],
  );
  assert.deepEqual(read(db, "SELECT turn_id, phase, phase_at FROM turn_records WHERE is_open = 1"), [
    '["r2","Waiting",160]',
    '["r3","Snapshotting",175]',
    '["s1","Offered",390]',
    '["t1","Ended",480]',
    '["w1","Waiting",96]',
  ]);
  assert.deepEqual(read(db, "SELECT name, session_id FROM session_record_names WHERE name = 'brave otter'"), [
    '["brave otter","running"]',
  ]);
});

test("the copy names the failed turn whose events a subscription sends again, also when another turn took it over", () => {
  const db = databaseBefore(COPY);
  db.exec(readFileSync(new URL("./tenant-rows.sql", import.meta.url), "utf8"));
  copy(db);
  const failed = at("failedDeliveryTurnId");
  assert.deepEqual(
    read(db, `SELECT subscription_id, ${failed} FROM subscription_records r WHERE ${failed} IS NOT NULL`),
    ['["undelivered","i2"]'],
  );
});

test("the runtime reads every JSON column the copy wrote", () => {
  const db = databaseBefore(COPY);
  db.exec(readFileSync(new URL("./tenant-rows.sql", import.meta.url), "utf8"));
  copy(db);
  const columns = [
    { query: "SELECT details AS json FROM session_records", schema: SessionDetailsSchema },
    { query: "SELECT details AS json FROM turn_records", schema: TurnDetailsSchema },
    { query: "SELECT events AS json FROM event_pages", schema: EventPageSchema },
    { query: "SELECT details AS json FROM subscription_records", schema: SubscriptionDetailsSchema },
    { query: "SELECT details AS json FROM wake_triggers", schema: WakeTriggerDetailsSchema },
    { query: "SELECT details AS json FROM wake_schedules", schema: WakeScheduleDetailsSchema },
    { query: "SELECT details AS json FROM prebuild_records", schema: PrebuildDetailsSchema },
  ];
  for (const { query, schema } of columns)
    for (const { json } of db.prepare(query).all()) schema.parse(JSON.parse(String(json)));
});

test("the event ids go on where they were after every event expired", () => {
  const db = databaseBefore(COPY);
  db.exec(`INSERT INTO events (event_id, payload, created_at) VALUES (41, '{"event":"HostOnline","hostId":"h1"}', 1)`);
  db.exec("DELETE FROM events");
  copy(db);
  assert.deepEqual(read(db, "SELECT * FROM event_pages"), ['[41,41,0,"[]"]']);
});

const OLDER_ROWS = `
  INSERT INTO sessions (session_id, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model, state,
    last_line_seq, endpoint, created_at, updated_at, box_memory_mib) VALUES
    ('live', 'p1', 'h1', 'b1', 'agent', 'https://github.com/o/r', 'ClaudeCode', '1.0', 'opus', 'Idle', 3, 'https://api.example', 1, 9, 8192),
    ('gone', 'p1', 'h1', 'b2', 'agent', 'https://github.com/o/r', 'ClaudeCode', '1.0', 'opus', 'Archived', 1, 'https://api.example', 2, 8, 4096);
  INSERT INTO session_tags VALUES ('live', 'crew:a');
  INSERT INTO turns (turn_id, session_id, host_id, box_id, prompt, state, line_count, created_at, updated_at) VALUES
    ('t1', 'live', 'h1', 'b1', 'First', 'Completed', 3, 1, 5),
    ('t2', 'live', 'h1', 'b1', 'Second', 'Failed', 0, 6, 7),
    ('t3', 'gone', 'h1', 'b2', 'Only', 'Completed', 1, 2, 4);
  INSERT INTO turn_failures VALUES ('t2', 'live', 'HarnessExited', 'it exited', '2026-10-01T08:00:00.000Z', 7);
  INSERT INTO snapshots VALUES ('n1', 'live', 'b1', 't1', 1, 't/live/work/1', 8, 5, 5), ('n2', 'gone', 'b2', 't3', 1, 't/gone/work/1', 8, 4, 4);
  INSERT INTO events (event_id, payload, created_at) VALUES (7, '{"event":"SessionIdle","sessionId":"live"}', 7);
  INSERT INTO event_sessions (event_id, session_id) VALUES (7, 'live');
  INSERT INTO subscriptions (subscription_id, session_id, prompt, goal, expires_at, cursor_event_id, created_at, updated_at)
    VALUES ('s1', 'live', 'Watch', 'Done', '2027-01-01T00:00:00.000Z', 7, 6, 6);
  INSERT INTO subscription_events VALUES ('s1', 'TurnFailed');
  INSERT INTO subscription_crew_tags VALUES ('s1', 'crew:a');
  INSERT INTO subscription_actives VALUES ('s1');`;

const migrationFiles = readdirSync(migrations)
  .filter((name) => name.endsWith(".sql") && name <= COPY)
  .sort()
  .map((name) => ({ name, sql: readFileSync(new URL(name, migrations), "utf8") }));
const withDrop = [
  ...migrationFiles,
  { name: "drop.sql", sql: readFileSync(new URL("./tenant-records-drop.sql", import.meta.url), "utf8") },
];

const migrate = async (db: DatabaseSync, list: typeof withDrop): Promise<void> => {
  const exec = (query: string, ...values: (string | number)[]): { toArray(): Record<string, unknown>[] } => {
    if (values.length === 0 && !query.startsWith("SELECT")) db.exec(query);
    const rows = values.length > 0 || query.startsWith("SELECT") ? db.prepare(query).all(...values) : [];
    return { toArray: () => rows };
  };
  await migrateDurableObject({ sql: { exec }, sync: () => Promise.resolve() }, list);
};

const schemaOf = (db: DatabaseSync): string[] => read(db, "SELECT type, name, sql FROM sqlite_master");

test("an upgrade that skips the copy release ends with the schema and rows of one that does not", async () => {
  const empty = new DatabaseSync(":memory:");
  await migrate(empty, withDrop);
  const schema = schemaOf(empty);
  for (const table of Object.keys(replaced)) assert.ok(!tablesOf(empty).includes(table), `${table} is dropped`);

  const newest = readFileSync(new URL("./tenant-rows.sql", import.meta.url), "utf8");
  const starts = { "0101": OLDER_ROWS, "0125": OLDER_ROWS, "0144": OLDER_ROWS, "0151": OLDER_ROWS, [COPY]: newest };
  for (const [start, rows] of Object.entries(starts)) {
    const upgrade = async (...releases: (typeof withDrop)[]): Promise<DatabaseSync> => {
      const db = new DatabaseSync(":memory:");
      await migrate(
        db,
        withDrop.filter(({ name }) => name < start),
      );
      db.exec(rows);
      for (const release of releases) await migrate(db, release);
      return db;
    };
    const together = await upgrade(withDrop);
    const apart = await upgrade(migrationFiles, withDrop);

    assert.deepEqual([schemaOf(together), schemaOf(apart)], [schema, schema], start);
    assert.deepEqual(together.prepare("PRAGMA foreign_key_check").all(), []);
    const tables = tablesOf(together).filter((table) => table !== "__migrations");
    assert.deepEqual(tableDump(together, tables), tableDump(apart, tables), start);
    if (rows !== OLDER_ROWS) continue;
    assert.deepEqual(
      read(together, `SELECT session_id, box_memory_mib, last_turn_state, ${at("turnIds")} FROM session_records r`),
      ['["gone",4096,"Completed","[\\"t3\\"]"]', '["live",8192,"Failed","[\\"t1\\",\\"t2\\"]"]'],
    );
  }
});

test("a copied event page closes at 256 KiB", () => {
  const db = databaseBefore(COPY);
  db.exec(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 6)
    INSERT INTO events (event_id, payload, created_at) SELECT i, json_object('event', printf('%.*c', 100000, 'x')), 1 FROM n`);
  copy(db);
  assert.deepEqual(read(db, "SELECT first_event_id, last_event_id FROM event_pages"), ["[1,2]", "[3,5]", "[6,6]"]);
});
