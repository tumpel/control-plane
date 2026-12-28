ALTER TABLE host_reports ADD COLUMN behind_supervisor_api INTEGER NOT NULL DEFAULT 0 CHECK (behind_supervisor_api IN (0, 1));
