-- bulk-data-reviewed: one row per session, holding the digests that name the released image its box disk was booted on
CREATE TABLE session_disk_images (
  session_id TEXT PRIMARY KEY REFERENCES session_records (session_id) ON DELETE CASCADE,
  image TEXT NOT NULL
);
