-- bulk-data-reviewed: the column holds the id of the box that the asking host keeps, and never a prompt
ALTER TABLE line_turns ADD COLUMN asked TEXT NOT NULL DEFAULT '{}';
