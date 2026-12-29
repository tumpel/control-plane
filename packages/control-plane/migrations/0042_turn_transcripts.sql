-- bulk-data-reviewed: one row per turn that counts the files its lines are in, and outcome holds only the result and the cost so far
CREATE TABLE turn_transcripts (
  turn_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  is_open INTEGER NOT NULL CHECK (is_open IN (0, 1)),
  first_line_seq INTEGER NOT NULL,
  last_line_seq INTEGER NOT NULL,
  file_count INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (json_valid(outcome)),
  updated_at INTEGER NOT NULL
);
CREATE INDEX turn_transcripts_session ON turn_transcripts (tenant_id, session_id, first_line_seq);
