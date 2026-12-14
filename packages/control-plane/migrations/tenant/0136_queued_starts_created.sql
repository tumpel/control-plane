-- bulk-data-reviewed: the index holds each queued start's created_at and session_id, so a session list page reads the queue in order instead of sorting it.
CREATE INDEX queued_starts_created ON queued_starts (created_at, session_id);
