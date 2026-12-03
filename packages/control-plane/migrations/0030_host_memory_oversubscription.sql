ALTER TABLE hosts ADD COLUMN memory_oversubscription_percent INTEGER NOT NULL DEFAULT 25 CHECK (memory_oversubscription_percent BETWEEN 0 AND 100);
