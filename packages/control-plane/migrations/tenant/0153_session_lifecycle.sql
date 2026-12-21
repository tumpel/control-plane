CREATE TABLE session_lifecycle_timers (
  timers_key INTEGER PRIMARY KEY CHECK (timers_key = 1),
  idle_seconds INTEGER NOT NULL CHECK (idle_seconds BETWEEN 1 AND 2147483647),
  suspended_seconds INTEGER NOT NULL CHECK (suspended_seconds BETWEEN 1 AND 2147483647),
  stopped_seconds INTEGER NOT NULL CHECK (stopped_seconds BETWEEN 1 AND 2147483647),
  updated_at INTEGER NOT NULL
);

-- bulk-data-reviewed: one step name and one ISO 8601 time per session
CREATE TABLE session_lifecycle_dues (
  session_id TEXT PRIMARY KEY REFERENCES sessions (session_id) ON DELETE CASCADE,
  step TEXT NOT NULL CHECK (step IN ('Suspend', 'Stop', 'Archive')),
  due_at TEXT NOT NULL
);

CREATE INDEX session_lifecycle_dues_due ON session_lifecycle_dues (due_at);

-- bulk-data-reviewed: one step name per session
CREATE TABLE session_lifecycle_claims (
  session_id TEXT PRIMARY KEY REFERENCES sessions (session_id) ON DELETE CASCADE,
  step TEXT NOT NULL CHECK (step IN ('Suspend', 'Stop', 'Archive')),
  claimed_at INTEGER NOT NULL
);

CREATE INDEX sessions_state_updated ON sessions (state, updated_at);

CREATE TABLE session_lifecycle_start (
  start_key INTEGER PRIMARY KEY CHECK (start_key = 1),
  started_at INTEGER NOT NULL
);
