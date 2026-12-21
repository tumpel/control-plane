-- bulk-data-reviewed: one row per prebuild, holding only the prebuild id and the starting principal id
CREATE TABLE prebuild_starters (
  prebuild_id TEXT PRIMARY KEY NOT NULL REFERENCES prebuilds (prebuild_id),
  principal_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
INSERT INTO prebuild_starters (prebuild_id, principal_id, created_at)
SELECT prebuild_sessions.prebuild_id, sessions.principal_id, prebuild_sessions.created_at
FROM prebuild_sessions
JOIN sessions ON sessions.session_id = prebuild_sessions.session_id;
