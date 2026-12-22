-- bulk-data-reviewed: host_held_sessions holds one session id for each box a host reports, bounded by the host's box slots
CREATE TABLE host_held_sessions (
  host_id TEXT NOT NULL REFERENCES host_reports (host_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  PRIMARY KEY (host_id, session_id)
);
