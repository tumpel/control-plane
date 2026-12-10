CREATE TABLE antigravity_credential_owners (
  secret_set_id TEXT NOT NULL PRIMARY KEY REFERENCES secret_sets (secret_set_id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL,
  member_updated_at INTEGER NOT NULL
);
