-- bulk-data-reviewed: one retry timestamp and two ids per temporarily refused wake
ALTER TABLE turn_resends ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rate_limit_wakes ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;

CREATE TABLE rate_limit_wake_retries (
  session_id TEXT NOT NULL,
  wake_at TEXT NOT NULL,
  due_at TEXT NOT NULL,
  PRIMARY KEY (session_id, wake_at),
  FOREIGN KEY (session_id, wake_at) REFERENCES rate_limit_wakes (session_id, wake_at) ON DELETE CASCADE
);

CREATE INDEX rate_limit_wake_retries_due ON rate_limit_wake_retries (due_at);
