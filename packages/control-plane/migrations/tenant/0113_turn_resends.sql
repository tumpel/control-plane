-- bulk-data-reviewed: one reset timestamp and two ids per pending resend, one caller per turn when it differs from the session owner
CREATE TABLE turn_resends (
  turn_id TEXT NOT NULL PRIMARY KEY REFERENCES turn_failures (turn_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions (session_id) ON DELETE CASCADE,
  resend_at TEXT NOT NULL
);

CREATE UNIQUE INDEX turn_resends_session ON turn_resends (session_id);
CREATE INDEX turn_resends_due ON turn_resends (resend_at);

CREATE TABLE turn_callers (
  turn_id TEXT NOT NULL PRIMARY KEY REFERENCES turns (turn_id) ON DELETE CASCADE,
  caller TEXT NOT NULL CHECK (json_valid(caller))
);
