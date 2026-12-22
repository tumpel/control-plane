ALTER TABLE hosts ADD COLUMN weight INTEGER NOT NULL DEFAULT 1 CHECK (typeof(weight) = 'integer' AND weight >= 1);
