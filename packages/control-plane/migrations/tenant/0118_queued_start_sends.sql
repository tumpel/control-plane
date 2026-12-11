-- bulk-data-reviewed: queued_start_sends holds one row per turn sent to a queued start, deleted with its start or when an attempt commits the session
CREATE TABLE queued_start_sends (
  turn_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES queued_starts (session_id) ON DELETE CASCADE,
  send TEXT NOT NULL,
  caller TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX queued_start_sends_session ON queued_start_sends (session_id, created_at);
