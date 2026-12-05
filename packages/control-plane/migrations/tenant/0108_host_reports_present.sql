ALTER TABLE host_reports ADD COLUMN present INTEGER NOT NULL DEFAULT 0 CHECK (present IN (0, 1));
UPDATE host_reports SET present = 1 WHERE heard_at >= CAST(unixepoch('subsec') * 1000 AS INTEGER) - 90000;
