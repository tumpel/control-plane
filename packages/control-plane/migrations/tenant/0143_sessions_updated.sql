-- bulk-data-reviewed: the index holds each session's updated_at and session_id, so a session list page reads the most recently updated sessions in order instead of sorting them.
CREATE INDEX sessions_updated ON sessions (updated_at, session_id);
