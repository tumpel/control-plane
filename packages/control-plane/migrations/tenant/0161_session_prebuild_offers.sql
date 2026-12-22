-- bulk-data-reviewed: one row per session, holding the prebuild ids and digests or the one-line reason its last boot was offered
CREATE TABLE session_prebuild_offers (
  session_id TEXT PRIMARY KEY REFERENCES sessions (session_id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  choice TEXT NOT NULL
);
