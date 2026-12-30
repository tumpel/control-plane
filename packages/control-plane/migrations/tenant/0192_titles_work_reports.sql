-- bulk-data-reviewed: title and session_title hold at most 120 characters, work holds two times and three counts, cancelled_by holds the ids of one caller, and tasks holds the at most 50 tasks of one report, which replaces the one before it
ALTER TABLE session_records ADD COLUMN title TEXT NOT NULL DEFAULT '';
ALTER TABLE turn_records ADD COLUMN work TEXT NOT NULL DEFAULT '{}';
ALTER TABLE turn_records ADD COLUMN cancelled_by TEXT NOT NULL DEFAULT '{}';
ALTER TABLE triggers ADD COLUMN session_title TEXT NOT NULL DEFAULT '';
ALTER TABLE wake_schedules ADD COLUMN session_title TEXT NOT NULL DEFAULT '';
CREATE TABLE subscription_reports (
  subscription_id TEXT PRIMARY KEY REFERENCES subscription_records (subscription_id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  tasks TEXT NOT NULL CHECK (json_valid(tasks)),
  reported_at INTEGER NOT NULL
) WITHOUT ROWID;
