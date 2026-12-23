-- bulk-data-reviewed: box_memory holds one number, and a turn_memory row holds ids and one number
ALTER TABLE turn_records ADD COLUMN box_memory TEXT NOT NULL DEFAULT '{}';
CREATE TABLE turn_memory (
  created_at INTEGER NOT NULL,
  turn_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES session_records (session_id) ON DELETE CASCADE,
  persona_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  used_mib INTEGER NOT NULL CHECK (used_mib > 0),
  PRIMARY KEY (created_at, turn_id)
) WITHOUT ROWID;
