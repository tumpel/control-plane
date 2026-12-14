-- bulk-data-reviewed: each revision is one integer: a set counts its member writes, a member keeps the count it was written at, and a credential holder keeps the count it handed over.
ALTER TABLE secret_sets ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE secret_values ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE credential_handover_holders ADD COLUMN member_revision INTEGER NOT NULL DEFAULT 0;
