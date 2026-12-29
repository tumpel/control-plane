-- bulk-data-reviewed: the column holds when a host asked for the turn and the id of the box it keeps, and never a prompt
ALTER TABLE line_turns ADD COLUMN asked TEXT NOT NULL DEFAULT '{}';
