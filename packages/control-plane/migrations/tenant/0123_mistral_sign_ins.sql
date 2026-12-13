-- bulk-data-reviewed: one sign-in attempt per row: ids, two Mistral URLs, one sealed verifier and one fixed failure detail
CREATE TABLE mistral_sign_ins (
  mistral_sign_in_id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  secret_set_id TEXT NOT NULL,
  process_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE mistral_sign_in_waits (
  mistral_sign_in_id TEXT PRIMARY KEY REFERENCES mistral_sign_ins (mistral_sign_in_id) ON DELETE CASCADE,
  sign_in_url TEXT NOT NULL,
  poll_url TEXT NOT NULL,
  verifier_sealed TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE mistral_sign_in_exchanges (
  mistral_sign_in_id TEXT PRIMARY KEY REFERENCES mistral_sign_ins (mistral_sign_in_id) ON DELETE CASCADE,
  exchange_due_at INTEGER NOT NULL
);

CREATE TABLE mistral_sign_in_completions (
  mistral_sign_in_id TEXT PRIMARY KEY REFERENCES mistral_sign_ins (mistral_sign_in_id) ON DELETE CASCADE,
  completed_at INTEGER NOT NULL
);

CREATE TABLE mistral_sign_in_failures (
  mistral_sign_in_id TEXT PRIMARY KEY REFERENCES mistral_sign_ins (mistral_sign_in_id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  detail TEXT NOT NULL,
  failed_at INTEGER NOT NULL
);
