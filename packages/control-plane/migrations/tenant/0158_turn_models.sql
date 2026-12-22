-- bulk-data-reviewed: one row per turn in flight when its session moved to another model, holding only a turn id and a model name
CREATE TABLE turn_models (
  turn_id TEXT PRIMARY KEY NOT NULL REFERENCES turns (turn_id) ON DELETE CASCADE,
  model TEXT NOT NULL
);
