-- bulk-data-reviewed: one row per cold offer that named a prebuild layer, holding only the turn and prebuild ids
CREATE TABLE turn_prebuild_layers (
  turn_id TEXT PRIMARY KEY NOT NULL REFERENCES turns (turn_id) ON DELETE CASCADE,
  prebuild_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX turn_prebuild_layers_prebuild ON turn_prebuild_layers (prebuild_id);
