-- bulk-data-reviewed: one credential holder and revision per handover.
CREATE TABLE credential_handover_holders (
  credential_handover_id TEXT NOT NULL PRIMARY KEY REFERENCES credential_handovers (credential_handover_id) ON DELETE CASCADE,
  secret_set_id TEXT NOT NULL,
  member_name TEXT NOT NULL,
  member_updated_at INTEGER NOT NULL
);
