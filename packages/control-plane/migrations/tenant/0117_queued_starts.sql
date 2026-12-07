-- bulk-data-reviewed: queued_starts holds one row per accepted start that no host has taken yet, deleted when an attempt commits its session
CREATE TABLE queued_starts (
  session_id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL UNIQUE,
  input TEXT NOT NULL,
  box_disk_mib INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
