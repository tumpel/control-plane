ALTER TABLE queued_starts ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE queued_starts
  SET updated_at = COALESCE((SELECT MAX(created_at) FROM queued_start_sends WHERE session_id = queued_starts.session_id), created_at);
CREATE INDEX queued_starts_updated ON queued_starts (updated_at, session_id);
