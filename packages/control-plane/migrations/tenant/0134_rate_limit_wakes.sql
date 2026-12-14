-- bulk-data-reviewed: one session id, one action and three fixed-width timestamps per refused session and window
CREATE TABLE rate_limit_wakes (
  session_id TEXT NOT NULL REFERENCES sessions (session_id) ON DELETE CASCADE,
  wake_at TEXT NOT NULL,
  action TEXT NOT NULL,
  refused_at TEXT NOT NULL,
  due_at TEXT NOT NULL,
  PRIMARY KEY (session_id, wake_at)
);

CREATE INDEX rate_limit_wakes_due ON rate_limit_wakes (due_at);
