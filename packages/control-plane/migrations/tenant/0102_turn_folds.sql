-- bulk-data-reviewed: turn_folds holds two turn ids per queued turn folded into the turn that runs it, and turn_fold_cancels holds a short failure detail for a folded turn to cancel if its fold is undone
CREATE TABLE turn_folds (
  turn_id TEXT NOT NULL PRIMARY KEY REFERENCES turns (turn_id) ON DELETE CASCADE,
  head_turn_id TEXT NOT NULL REFERENCES turns (turn_id) ON DELETE CASCADE CHECK (head_turn_id != turn_id)
);

CREATE INDEX turn_folds_head ON turn_folds (head_turn_id);

CREATE TABLE turn_fold_cancels (
  turn_id TEXT NOT NULL PRIMARY KEY REFERENCES turn_folds (turn_id) ON DELETE CASCADE,
  detail TEXT NOT NULL CHECK (length(detail) > 0)
);

ALTER TABLE subscription_turns ADD COLUMN after_event_id INTEGER NOT NULL DEFAULT 0;
UPDATE subscription_turns SET after_event_id = last_event_id;
