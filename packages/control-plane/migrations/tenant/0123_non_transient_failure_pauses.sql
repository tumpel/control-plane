-- bulk-data-reviewed: one bounded failure streak or pause reason row per subscription or schedule trigger, and one origin row per scheduled turn
CREATE TABLE subscription_session_failures (
  subscription_id TEXT PRIMARY KEY REFERENCES subscriptions (subscription_id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  failure_count INTEGER NOT NULL CHECK (failure_count >= 1),
  updated_at INTEGER NOT NULL
);

CREATE TABLE trigger_schedule_failures (
  trigger_id TEXT PRIMARY KEY REFERENCES triggers (trigger_id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  failure_count INTEGER NOT NULL CHECK (failure_count >= 1),
  updated_at INTEGER NOT NULL
);

CREATE TABLE trigger_schedule_failure_pauses (
  trigger_id TEXT PRIMARY KEY REFERENCES trigger_schedule_pauses (trigger_id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  turn_id TEXT NOT NULL REFERENCES turns (turn_id) ON DELETE CASCADE
);

CREATE TABLE turn_trigger_origins (
  turn_id TEXT PRIMARY KEY REFERENCES turns (turn_id) ON DELETE CASCADE,
  trigger_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  UNIQUE (trigger_id, delivery_id)
);
