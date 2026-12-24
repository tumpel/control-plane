ALTER TABLE prebuild_configurations ADD COLUMN host_faults INTEGER NOT NULL DEFAULT 0 CHECK (host_faults >= 0);
