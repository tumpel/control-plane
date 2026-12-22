ALTER TABLE hosts ADD COLUMN weight INTEGER NOT NULL DEFAULT 0 CHECK (typeof(weight) = 'integer' AND weight BETWEEN -10 AND 10);
