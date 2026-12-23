-- bulk-data-reviewed: next_box holds one number
ALTER TABLE session_records ADD COLUMN next_box TEXT NOT NULL DEFAULT '{}';
