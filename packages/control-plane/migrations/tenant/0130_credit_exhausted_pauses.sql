-- bulk-data-reviewed: one turn id and one fixed-width pause timestamp per subscription
CREATE TABLE subscription_credit_exhausted_pauses (
  subscription_id TEXT PRIMARY KEY REFERENCES subscriptions (subscription_id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  paused_at TEXT NOT NULL
);
