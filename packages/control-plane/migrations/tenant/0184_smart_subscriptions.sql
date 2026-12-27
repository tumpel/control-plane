-- bulk-data-reviewed: conditions holds at most ten conditions of at most 500 characters, and a judgement is due only until its verdicts are stored
CREATE TABLE smart_subscriptions (
  session_id TEXT PRIMARY KEY,
  foreman_session_id TEXT NOT NULL REFERENCES session_records (session_id) ON DELETE CASCADE,
  conditions TEXT NOT NULL CHECK (json_valid(conditions)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE judgements_due (
  turn_id TEXT PRIMARY KEY REFERENCES turn_records (turn_id) ON DELETE CASCADE,
  due_at INTEGER NOT NULL
) WITHOUT ROWID;
