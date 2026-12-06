-- bulk-data-reviewed: host_id and turn_id are entity ids
CREATE TABLE host_welcomes (host_id TEXT PRIMARY KEY NOT NULL);
CREATE TABLE turn_cancels (turn_id TEXT PRIMARY KEY NOT NULL REFERENCES turns (turn_id) ON DELETE CASCADE);
