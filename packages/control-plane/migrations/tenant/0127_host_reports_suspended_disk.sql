ALTER TABLE host_reports ADD COLUMN suspended_disk_mib INTEGER NOT NULL DEFAULT 0 CHECK (suspended_disk_mib >= 0);
