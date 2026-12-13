-- bulk-data-reviewed: session, host and box ids only
CREATE TABLE pending_discards (
  session_id TEXT NOT NULL REFERENCES sessions (session_id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  box_id TEXT NOT NULL,
  PRIMARY KEY (session_id, host_id, box_id)
);
