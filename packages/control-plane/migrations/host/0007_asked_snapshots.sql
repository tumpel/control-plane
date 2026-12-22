-- bulk-data-reviewed: asked holds an id, a box and an expiry for at most one snapshot per box of the host
ALTER TABLE ledger ADD COLUMN asked TEXT NOT NULL DEFAULT '[]';
