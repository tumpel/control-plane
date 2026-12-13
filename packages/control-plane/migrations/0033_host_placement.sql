-- bulk-data-reviewed: placement is a short enum value, not bulk data
ALTER TABLE hosts ADD COLUMN placement TEXT NOT NULL DEFAULT 'Open' CHECK (placement IN ('Open', 'Paused'));
