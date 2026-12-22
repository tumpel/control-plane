-- bulk-data-reviewed: planned_snapshot says whether a running turn has a planned snapshot, and holds the id, number and storage key of that one snapshot
ALTER TABLE turn_records ADD COLUMN planned_snapshot TEXT NOT NULL DEFAULT '{"state":"NotPlanned"}';
