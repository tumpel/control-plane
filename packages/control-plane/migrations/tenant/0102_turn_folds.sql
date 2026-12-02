-- bulk-data-reviewed: turn_folds holds two turn ids and a time per queued turn folded into the turn that runs it
CREATE TABLE turn_folds (
  turn_id TEXT PRIMARY KEY REFERENCES turns (turn_id) ON DELETE CASCADE,
  head_turn_id TEXT NOT NULL REFERENCES turns (turn_id) ON DELETE CASCADE CHECK (head_turn_id != turn_id),
  created_at INTEGER NOT NULL
);

CREATE INDEX turn_folds_head ON turn_folds (head_turn_id);
