-- bulk-data-reviewed: session and box ids only
CREATE TABLE suspended_disks (
  session_id TEXT PRIMARY KEY REFERENCES sessions (session_id) ON DELETE CASCADE,
  box_id TEXT NOT NULL,
  disk_bytes INTEGER NOT NULL CHECK (disk_bytes > 0),
  retained_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);
