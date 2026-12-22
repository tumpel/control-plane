-- bulk-data-reviewed: at most one small entry per box of this host
ALTER TABLE ledger ADD COLUMN asked TEXT NOT NULL DEFAULT '[]';
