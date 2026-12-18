-- queued_starts.updated_at materializes the queued start's effective updated key, its own created_at bumped to a queued send's created_at, so the default session list seeks an index instead of evaluating a correlated MAX per row. The DEFAULT 0 exists only because SQLite requires a constant default on ADD COLUMN NOT NULL; the UPDATE backfills every row.
ALTER TABLE queued_starts ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE queued_starts
  SET updated_at = COALESCE((SELECT MAX(created_at) FROM queued_start_sends WHERE session_id = queued_starts.session_id), created_at);
CREATE INDEX queued_starts_updated ON queued_starts (updated_at, session_id);
