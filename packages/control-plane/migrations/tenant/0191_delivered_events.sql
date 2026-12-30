-- bulk-data-reviewed: the column holds the id and type of at most 100 events that a turn delivers, and the ids of the session and turn each is about
ALTER TABLE turn_records ADD COLUMN delivered_events TEXT NOT NULL DEFAULT '[]';
