CREATE INDEX session_records_closed_created ON session_records (created_at, session_id) WHERE is_open = 0;
CREATE INDEX wake_schedules_session ON wake_schedules (session_id, created_at, trigger_id);
