-- bulk-data-reviewed: a row holds the ids, the sender and the model of one turn that waits on its host, and never its prompt
CREATE TABLE line_turns (
  turn_id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  model TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX line_turns_session ON line_turns (session_id, created_at);
CREATE INDEX line_turns_host ON line_turns (host_id);
