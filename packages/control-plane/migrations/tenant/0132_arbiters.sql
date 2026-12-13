-- bulk-data-reviewed: an arbiter holds ids, a name and a model name.
CREATE TABLE arbiters (
  arbiter_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL CHECK (provider IN ('TypeSafe', 'OpenRouter')),
  model TEXT NOT NULL,
  secret_set_id TEXT NOT NULL REFERENCES secret_sets (secret_set_id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
