ALTER TABLE prebuild_configurations ADD COLUMN host_faults INTEGER NOT NULL DEFAULT 0 CHECK (host_faults >= 0);
ALTER TABLE prebuild_key_reads ADD COLUMN rebuild INTEGER NOT NULL DEFAULT 0 CHECK (rebuild IN (0, 1));
