-- bulk-data-reviewed: the question is one Summary line; state, choices, probabilities and the raw answer live in R2 under document_key.
CREATE TABLE rulings (
  ruling_id TEXT PRIMARY KEY,
  arbiter_id TEXT NOT NULL REFERENCES arbiters (arbiter_id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  question TEXT NOT NULL,
  pick TEXT NOT NULL,
  confidence REAL NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  latency_milliseconds INTEGER NOT NULL,
  document_key TEXT NOT NULL,
  document_digest TEXT NOT NULL,
  document_size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX rulings_by_arbiter ON rulings (arbiter_id, created_at);

-- bulk-data-reviewed: ids only.
CREATE TABLE ruling_turn_callers (
  ruling_id TEXT PRIMARY KEY REFERENCES rulings (ruling_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL
);

CREATE TABLE ruling_costs (
  ruling_id TEXT PRIMARY KEY REFERENCES rulings (ruling_id) ON DELETE CASCADE,
  cost_micro_usd INTEGER NOT NULL
);
