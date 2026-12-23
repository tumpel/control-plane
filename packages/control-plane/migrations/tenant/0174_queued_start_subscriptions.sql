-- bulk-data-reviewed: queued_start_subscriptions holds the plan, the goal and the state of a subscription whose session waits for its first box, moved to subscription_records when an attempt commits the session
CREATE TABLE queued_start_subscriptions (
  subscription_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  crew_id TEXT REFERENCES crews (crew_id) ON DELETE SET NULL,
  state TEXT NOT NULL CHECK (state IN ('Active', 'Paused', 'Ended')),
  cursor_event_id INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  goal TEXT NOT NULL,
  details TEXT NOT NULL CHECK (json_valid(details))
) WITHOUT ROWID;

CREATE INDEX queued_start_subscriptions_session ON queued_start_subscriptions (session_id);
CREATE INDEX queued_start_subscriptions_open ON queued_start_subscriptions (session_id) WHERE state != 'Ended';
