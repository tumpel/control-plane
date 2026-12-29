-- bulk-data-reviewed: the id of the newest change of a schedule, one short text per row
ALTER TABLE clock_schedules ADD COLUMN change TEXT NOT NULL DEFAULT '';
