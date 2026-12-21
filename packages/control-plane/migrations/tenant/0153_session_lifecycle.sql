-- bulk-data-reviewed: one row per tenant, persona and session holding ids, a step name and timeouts in seconds
CREATE TABLE session_lifecycle_timeouts (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  idle_seconds INTEGER CHECK (idle_seconds >= 1),
  suspended_seconds INTEGER CHECK (suspended_seconds >= 1),
  stopped_seconds INTEGER CHECK (stopped_seconds >= 1)
);

CREATE TABLE persona_session_lifecycle (
  persona_id TEXT PRIMARY KEY REFERENCES personas (persona_id) ON DELETE CASCADE,
  idle_seconds INTEGER CHECK (idle_seconds >= 1),
  suspended_seconds INTEGER CHECK (suspended_seconds >= 1),
  stopped_seconds INTEGER CHECK (stopped_seconds >= 1)
);

CREATE TABLE session_lifecycle_dues (
  session_id TEXT PRIMARY KEY REFERENCES sessions (session_id) ON DELETE CASCADE,
  step TEXT NOT NULL CHECK (step IN ('Suspend', 'Stop', 'Archive')),
  due_at INTEGER NOT NULL
);

CREATE INDEX session_lifecycle_dues_due_at ON session_lifecycle_dues (due_at);

CREATE TABLE box_suspends (
  session_id TEXT PRIMARY KEY REFERENCES sessions (session_id) ON DELETE CASCADE,
  box_id TEXT NOT NULL
);

CREATE TABLE person_stops (
  session_id TEXT PRIMARY KEY REFERENCES sessions (session_id) ON DELETE CASCADE
);
