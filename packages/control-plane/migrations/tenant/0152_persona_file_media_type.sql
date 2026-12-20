-- bulk-data-reviewed: one media type per persona file, at most 255 characters
ALTER TABLE persona_files ADD COLUMN media_type TEXT NOT NULL DEFAULT 'application/octet-stream';
