-- bulk-data-reviewed: runtime holds a fixed set of bounded host settings
ALTER TABLE hosts ADD COLUMN runtime TEXT NOT NULL DEFAULT '{}' CHECK (json_type(runtime) = 'object');
