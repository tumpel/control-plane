-- bulk-data-reviewed: one row per session booted from a prebuild, holding a session id and a 64-character digest
CREATE TABLE session_prebuild_checkouts (
  session_id TEXT PRIMARY KEY REFERENCES session_prebuild_boots (session_id) ON DELETE CASCADE,
  input_digest TEXT NOT NULL
);
