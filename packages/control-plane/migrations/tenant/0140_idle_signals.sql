-- bulk-data-reviewed: one event id per subscription an idle event wakes, and one row per wake turn that carries it
CREATE TABLE subscription_idle_signals (
  subscription_id TEXT PRIMARY KEY REFERENCES subscriptions (subscription_id) ON DELETE CASCADE,
  signal_event_id INTEGER NOT NULL
);

CREATE TABLE subscription_idle_wake_turns (
  turn_id TEXT PRIMARY KEY REFERENCES turns (turn_id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL REFERENCES subscriptions (subscription_id) ON DELETE CASCADE
);
