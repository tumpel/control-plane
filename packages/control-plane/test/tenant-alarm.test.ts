import assert from "node:assert/strict";
import { test } from "node:test";
import { armTenantAlarm } from "../src/tenant-alarm.ts";
import { migratedDatabase, Storage } from "./scenarios/harness/runtime.ts";

const MIGRATIONS = new URL("../migrations/tenant/", import.meta.url);
const RESEND_AT = "2026-12-10T08:00:00Z";
const EARLIER_DUE_AT = "2026-12-10T07:30:00Z";
const LATER_DUE_AT = "2026-12-10T09:00:00Z";

const arm = (storage: Storage, sendingTurnId?: string): Promise<void> =>
  armTenantAlarm(storage as unknown as Parameters<typeof armTenantAlarm>[0], sendingTurnId);

const migrated = (): Storage => new Storage(migratedDatabase(MIGRATIONS));

const seeded = (): Storage => {
  const storage = migrated();
  storage.sql.exec(
    `INSERT INTO sessions (session_id, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model, state, last_line_seq, endpoint, created_at, updated_at)
    VALUES ('ses_foreman', 'prn_owner', 'hst_one', 'box_one', 'prs_reviewer', 'https://github.com/acme/app', 'ClaudeCode', '2.1.4', 'opus', 'Running', 1, '', 1, 1)`,
  );
  storage.sql.exec(
    `INSERT INTO turns (turn_id, session_id, box_id, prompt, state, line_count, created_at, updated_at)
    VALUES ('trn_retry', 'ses_foreman', 'box_one', 'finish the plan', 'Failed', 3, 1, 1)`,
  );
  storage.sql.exec(
    `INSERT INTO turn_failures (turn_id, session_id, reason, detail, failed_at, created_at)
    VALUES ('trn_retry', 'ses_foreman', 'PlanLimitReached', 'the plan limit was reached', '2026-12-10T07:00:00Z', 1)`,
  );
  storage.sql.exec(
    "INSERT INTO turn_resends (turn_id, session_id, resend_at) VALUES ('trn_retry', 'ses_foreman', ?)",
    RESEND_AT,
  );
  for (const [triggerId, dueAt] of [
    ["trg_morning", EARLIER_DUE_AT],
    ["trg_evening", LATER_DUE_AT],
  ]) {
    storage.sql.exec(
      `INSERT INTO triggers (trigger_id, name, source, persona_id, model, prompt, principal_id, created_at, updated_at)
      VALUES (?, ?, 'Schedule', 'prs_reviewer', 'opus', 'plan the day', 'prn_owner', 1, 1)`,
      triggerId,
      triggerId,
    );
    storage.sql.exec("INSERT INTO trigger_schedule_dues (trigger_id, due_at) VALUES (?, ?)", triggerId, dueAt);
  }
  return storage;
};

test("the alarm arms at the earliest of the next resend and the earliest schedule due", async () => {
  const storage = seeded();

  await arm(storage);
  assert.equal(storage.alarmAt, Date.parse(EARLIER_DUE_AT));

  storage.sql.exec("DELETE FROM trigger_schedule_dues WHERE trigger_id = 'trg_morning'");
  await arm(storage);
  assert.equal(storage.alarmAt, Date.parse(RESEND_AT));

  await arm(storage, "trn_retry");
  assert.equal(storage.alarmAt, Date.parse(LATER_DUE_AT));
});

test("the alarm clears when nothing is due", async () => {
  const storage = seeded();
  await arm(storage);
  assert.notEqual(storage.alarmAt, null);

  storage.sql.exec("DELETE FROM trigger_schedule_dues");
  storage.sql.exec("DELETE FROM turn_resends");
  await arm(storage);
  assert.equal(storage.alarmAt, null);
});

test("the alarm arms at a still session's timer only when the session last changed before the lifecycle started", async () => {
  const storage = migrated();
  const insert = (sessionId: string, updatedAt: number) =>
    storage.sql.exec(
      `INSERT INTO sessions (session_id, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model, state, last_line_seq, endpoint, created_at, updated_at)
      VALUES (?, 'prn_owner', 'hst_one', ?, 'prs_reviewer', 'https://github.com/acme/app', 'ClaudeCode', '2.1.4', 'opus', 'Stopped', 1, '', ?, ?)`,
      sessionId,
      `box_${sessionId}`,
      updatedAt,
      updatedAt,
    );
  insert("ses_after", 5_000);
  await arm(storage);
  assert.equal(storage.alarmAt, null);

  storage.sql.exec("INSERT INTO session_lifecycle_start (start_key, started_at) VALUES (1, 4000)");
  await arm(storage);
  assert.equal(storage.alarmAt, null);

  insert("ses_before", 3_000);
  storage.sql.exec(
    "INSERT INTO session_lifecycle_timers (timers_key, idle_seconds, suspended_seconds, stopped_seconds, updated_at) VALUES (1, 60, 120, 180, 1)",
  );
  await arm(storage);
  assert.equal(storage.alarmAt, 3_000 + 180_000);
});
