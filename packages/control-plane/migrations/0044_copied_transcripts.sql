ALTER TABLE turn_transcripts ADD COLUMN is_copied INTEGER NOT NULL DEFAULT 0 CHECK (is_copied IN (0, 1)); -- 1 when the lines were stored the old way first, so the old files are there too
