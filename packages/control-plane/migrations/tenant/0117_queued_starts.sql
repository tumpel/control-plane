-- bulk-data-reviewed: queued_starts holds one row per accepted start that no host has taken yet, deleted when an attempt commits its session
CREATE TABLE queued_starts (
  session_id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL UNIQUE,
  input TEXT NOT NULL,
  box_disk_mib INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  failure_reason TEXT,
  failure_detail TEXT,
  failed_at TEXT,
  CHECK ((failure_reason IS NULL) = (failure_detail IS NULL) AND (failure_reason IS NULL) = (failed_at IS NULL))
);

DROP TRIGGER event_sessions_session_insert;

CREATE TRIGGER event_sessions_session_insert BEFORE INSERT ON event_sessions
WHEN NOT EXISTS (SELECT 1 FROM sessions WHERE session_id = NEW.session_id)
  AND NOT EXISTS (SELECT 1 FROM queued_starts WHERE session_id = NEW.session_id)
BEGIN
  SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed');
END;

CREATE TRIGGER queued_starts_failed_delete AFTER DELETE ON queued_starts
WHEN OLD.failed_at IS NOT NULL
BEGIN
  DELETE FROM event_sessions WHERE session_id = OLD.session_id;
END;
