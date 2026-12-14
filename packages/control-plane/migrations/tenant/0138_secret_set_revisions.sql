-- bulk-data-reviewed: each revision is one integer: a set counts its member writes, a member keeps the count it was written at, and a credential holder keeps the count it handed over.
ALTER TABLE secret_sets ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE secret_values ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE credential_handover_holders ADD COLUMN member_revision INTEGER NOT NULL DEFAULT 0;

UPDATE secret_values SET revision = updated_at;
UPDATE secret_sets SET revision = MAX(updated_at, COALESCE((SELECT MAX(updated_at) FROM secret_values WHERE secret_values.secret_set_id = secret_sets.secret_set_id), 0));
UPDATE credential_handover_holders SET member_revision = member_updated_at;
