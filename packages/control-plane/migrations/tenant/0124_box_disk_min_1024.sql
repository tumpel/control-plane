-- bulk-data-reviewed: session_id is a key.
ALTER TABLE personas ADD COLUMN box_disk_mib_next INTEGER NOT NULL DEFAULT 131072 CHECK (box_disk_mib_next BETWEEN 1024 AND 262144);
UPDATE personas SET box_disk_mib_next = box_disk_mib;
ALTER TABLE personas DROP COLUMN box_disk_mib;
ALTER TABLE personas RENAME COLUMN box_disk_mib_next TO box_disk_mib;

CREATE TABLE session_box_disk (
  session_id TEXT PRIMARY KEY REFERENCES sessions (session_id) ON DELETE CASCADE,
  box_disk_mib INTEGER NOT NULL CHECK (box_disk_mib BETWEEN 1024 AND 262144)
);
