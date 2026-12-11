-- bulk-data-reviewed: session, box and snapshot object keys only
CREATE TABLE suspended_disks (
  session_id TEXT PRIMARY KEY REFERENCES sessions (session_id) ON DELETE CASCADE,
  box_id TEXT NOT NULL,
  disk_bytes INTEGER NOT NULL CHECK (disk_bytes > 0),
  retained_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);

CREATE TABLE snapshot_deletions (
  storage_key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL CHECK (attempts BETWEEN 0 AND 10),
  retry_at INTEGER NOT NULL
);
