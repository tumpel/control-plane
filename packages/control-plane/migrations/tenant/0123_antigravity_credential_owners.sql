-- bulk-data-reviewed: stores two identifiers and the revision of the owned credential, without the credential value.
CREATE TABLE antigravity_credential_owners (
  secret_set_id TEXT NOT NULL PRIMARY KEY REFERENCES secret_sets (secret_set_id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL,
  member_updated_at INTEGER NOT NULL
);
