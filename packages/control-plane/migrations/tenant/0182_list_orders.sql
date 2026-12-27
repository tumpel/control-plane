-- bulk-data-reviewed: a row of either new table holds a trigger id and a time
CREATE INDEX session_records_closed_persona ON session_records (persona_id, last_turn_at) WHERE is_open = 0;
CREATE TABLE trigger_event_last_runs (
  trigger_id TEXT NOT NULL PRIMARY KEY REFERENCES triggers (trigger_id) ON DELETE CASCADE,
  fired_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE wake_trigger_last_runs (
  trigger_id TEXT NOT NULL PRIMARY KEY REFERENCES wake_triggers (trigger_id) ON DELETE CASCADE,
  fired_at INTEGER NOT NULL
) WITHOUT ROWID;
