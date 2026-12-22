-- bulk-data-reviewed: model_source holds one of three fixed words
ALTER TABLE sessions ADD COLUMN model_source TEXT NOT NULL DEFAULT 'Call' CHECK (model_source IN ('Call', 'Persona', 'Harness'));
ALTER TABLE turn_models ADD COLUMN model_source TEXT NOT NULL DEFAULT 'Call' CHECK (model_source IN ('Call', 'Persona', 'Harness'));
ALTER TABLE crew_members ADD COLUMN model_named INTEGER NOT NULL DEFAULT 1 CHECK (model_named IN (0, 1));
ALTER TABLE triggers ADD COLUMN model_named INTEGER NOT NULL DEFAULT 1 CHECK (model_named IN (0, 1));
