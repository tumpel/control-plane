-- bulk-data-reviewed: one row per turn-created secret set holding ids only.
CREATE TABLE secret_set_origins (
  secret_set_id TEXT PRIMARY KEY NOT NULL REFERENCES secret_sets (secret_set_id) ON DELETE CASCADE,
  origin_session_id TEXT NOT NULL,
  origin_turn_id TEXT NOT NULL
);
