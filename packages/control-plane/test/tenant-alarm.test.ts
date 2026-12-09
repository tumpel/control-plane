import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { armTenantAlarm } from "../src/tenant-alarm.ts";
import { Storage } from "./scenarios/harness/runtime.ts";

const MIGRATIONS = new URL("../migrations/tenant/", import.meta.url);
const CLEANUP_AT = Date.parse("2026-12-10T10:00:00Z");
const EARLIER_CLEANUP_AT = Date.parse("2026-12-10T07:00:00Z");
const RESEND_AT = "2026-12-10T08:00:00Z";
const EARLIER_DUE_AT = "2026-12-10T07:30:00Z";
const LATER_DUE_AT = "2026-12-10T09:00:00Z";

const arm = (storage: Storage, cleanupAt: number | null, sendingTurnId?: string): Promise<void> =>
  armTenantAlarm(storage as unknown as Parameters<typeof armTenantAlarm>[0], cleanupAt, sendingTurnId);

const migrated = (): Storage => {
  const storage = new Storage();
  for (const name of readdirSync(MIGRATIONS)
    .filter((file) => file.endsWith(".sql"))
    .sort()) {
    storage.sql.db.exec(readFileSync(new URL(name, MIGRATIONS), "utf8"));
  }
  return storage;
};

const seeded = (): Storage => {
  const storage = migrated();
  storage.sql.exec(
    `INSERT INTO sessions (session_id, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model, state, last_line_seq, endpoint, created_at, updated_at)
    VALUES ('ses_foreman', 'prn_owner', 'hst_one', 'box_one', 'prs_reviewer', 'https://github.com/acme/app', 'ClaudeCode', '2.1.4', 'opus', 'Idle', 1, '', 1, 1)`,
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

test("the alarm arms at the earliest of the next resend, the next cleanup and the earliest schedule due", async () => {
  const storage = seeded();

  await arm(storage, CLEANUP_AT);
  assert.equal(storage.alarmAt, Date.parse(EARLIER_DUE_AT));

  storage.sql.exec("DELETE FROM trigger_schedule_dues WHERE trigger_id = 'trg_morning'");
  await arm(storage, CLEANUP_AT);
  assert.equal(storage.alarmAt, Date.parse(RESEND_AT));

  await arm(storage, CLEANUP_AT, "trn_retry");
  assert.equal(storage.alarmAt, Date.parse(LATER_DUE_AT));

  await arm(storage, EARLIER_CLEANUP_AT);
  assert.equal(storage.alarmAt, EARLIER_CLEANUP_AT);
});

test("the alarm clears when nothing is due", async () => {
  const storage = seeded();
  await arm(storage, CLEANUP_AT);
  assert.notEqual(storage.alarmAt, null);

  storage.sql.exec("DELETE FROM trigger_schedule_dues");
  storage.sql.exec("DELETE FROM turn_resends");
  await arm(storage, null);
  assert.equal(storage.alarmAt, null);

  const empty = migrated();
  await arm(empty, null);
  assert.equal(empty.alarmAt, null);
});
