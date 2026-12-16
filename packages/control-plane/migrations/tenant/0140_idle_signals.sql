-- bulk-data-reviewed: one event id and one wake turn id per subscription that an idle event wakes
CREATE TABLE subscription_idle_signals (
  subscription_id TEXT PRIMARY KEY REFERENCES subscriptions (subscription_id) ON DELETE CASCADE,
  signal_event_id INTEGER NOT NULL,
  wake_turn_id TEXT
);
