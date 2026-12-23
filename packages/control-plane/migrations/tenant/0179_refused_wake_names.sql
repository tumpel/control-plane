-- bulk-data-reviewed: one row per refused wake name, until a call under that name is accepted
CREATE TABLE refused_wake_names (
  session_id TEXT NOT NULL REFERENCES session_records (session_id) ON DELETE CASCADE,
  wake_name TEXT NOT NULL,
  refused_at INTEGER NOT NULL,
  told INTEGER NOT NULL DEFAULT 0 CHECK (told IN (0, 1)),
  PRIMARY KEY (session_id, wake_name)
) WITHOUT ROWID;
