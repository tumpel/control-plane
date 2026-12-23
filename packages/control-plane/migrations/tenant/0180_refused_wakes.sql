-- bulk-data-reviewed: refused_wakes holds at most ten wake names, and one turn id with the names it lists
ALTER TABLE session_records ADD COLUMN refused_wakes TEXT NOT NULL DEFAULT '{}';
