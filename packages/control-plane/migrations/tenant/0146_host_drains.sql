-- bulk-data-reviewed: one row per host under revocation and one per failed session, holding ids, a host display name, a bounded failure reason and detail
CREATE TABLE host_drains (
  host_id TEXT PRIMARY KEY,
  host_name TEXT NOT NULL,
  revoke_at INTEGER NOT NULL,
  settles_as TEXT NOT NULL CHECK (settles_as IN ('Stopped', 'Failed'))
);

CREATE TABLE session_failures (
  session_id TEXT PRIMARY KEY REFERENCES sessions (session_id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  detail TEXT NOT NULL
);

INSERT INTO session_failures (session_id, reason, detail)
SELECT s.session_id, f.reason, f.detail FROM sessions s JOIN turn_failures f ON f.rowid = (
  SELECT latest.rowid FROM turn_failures latest WHERE latest.session_id = s.session_id
  ORDER BY latest.created_at DESC, latest.rowid DESC LIMIT 1
)
WHERE s.state = 'Failed';
