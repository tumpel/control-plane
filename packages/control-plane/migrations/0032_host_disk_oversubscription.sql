ALTER TABLE hosts ADD COLUMN disk_oversubscription_percent INTEGER NOT NULL DEFAULT 100 CHECK (typeof(disk_oversubscription_percent) = 'integer' AND disk_oversubscription_percent BETWEEN 0 AND 300);
