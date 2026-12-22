-- bulk-data-reviewed: planned_snapshot holds the id, number and storage key of the one snapshot a running turn will ask for
ALTER TABLE turn_records ADD COLUMN planned_snapshot TEXT NOT NULL DEFAULT '{}';
