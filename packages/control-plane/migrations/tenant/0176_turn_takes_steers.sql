ALTER TABLE turn_records ADD COLUMN takes_steers INTEGER NOT NULL DEFAULT 0 CHECK (takes_steers IN (0, 1));
