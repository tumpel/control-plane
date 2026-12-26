CREATE INDEX session_records_closed_persona ON session_records (persona_id, last_turn_at) WHERE is_open = 0;
ALTER TABLE triggers ADD COLUMN last_run_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE wake_triggers ADD COLUMN last_run_at INTEGER NOT NULL DEFAULT 0;
