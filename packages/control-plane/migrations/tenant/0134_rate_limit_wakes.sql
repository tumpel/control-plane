-- bulk-data-reviewed: one session id, one operation name and two fixed-width timestamps per waiting session
CREATE TABLE rate_limit_wakes (
  session_id TEXT PRIMARY KEY REFERENCES sessions (session_id) ON DELETE CASCADE,
  operation TEXT NOT NULL,
  refused_at TEXT NOT NULL,
  wake_at TEXT NOT NULL
);

CREATE INDEX rate_limit_wakes_due ON rate_limit_wakes (wake_at);
