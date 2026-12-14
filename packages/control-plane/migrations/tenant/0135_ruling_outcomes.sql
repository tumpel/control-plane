-- bulk-data-reviewed: one Summary note per ruling.
CREATE TABLE ruling_outcomes (
  ruling_id TEXT PRIMARY KEY REFERENCES rulings (ruling_id) ON DELETE CASCADE,
  verdict TEXT NOT NULL CHECK (verdict IN ('Followed', 'Overruled')),
  result TEXT NOT NULL CHECK (result IN ('Succeeded', 'Failed', 'Abandoned')),
  note TEXT NOT NULL,
  recorded_by_principal_id TEXT NOT NULL,
  recorded_at INTEGER NOT NULL
);

-- bulk-data-reviewed: one choice key per overruled ruling.
CREATE TABLE ruling_overrules (
  ruling_id TEXT PRIMARY KEY REFERENCES ruling_outcomes (ruling_id) ON DELETE CASCADE,
  chosen_key TEXT NOT NULL
);

-- bulk-data-reviewed: ids only.
CREATE TABLE ruling_outcome_turn_callers (
  ruling_id TEXT PRIMARY KEY REFERENCES ruling_outcomes (ruling_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL
);

-- bulk-data-reviewed: one model name per ruling.
CREATE TABLE ruling_arbiter_models (
  ruling_id TEXT PRIMARY KEY REFERENCES rulings (ruling_id) ON DELETE CASCADE,
  model TEXT NOT NULL
);
-- A ruling from before this migration never captured its arbiter's model; the model the provider says answered is the
-- closest record of what ran, while the arbiter's current model may have moved on since.
INSERT INTO ruling_arbiter_models (ruling_id, model) SELECT ruling_id, model FROM rulings;
