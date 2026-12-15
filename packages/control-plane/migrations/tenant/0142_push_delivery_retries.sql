-- bulk-data-reviewed: one device id, event id, bounded failure detail and timestamps per pending or failed push
INSERT OR IGNORE INTO push_subscription_events (push_subscription_id, event)
SELECT push_subscription_id, 'SubscriptionPaused' FROM push_subscriptions;
INSERT OR IGNORE INTO push_subscription_events (push_subscription_id, event)
SELECT push_subscription_id, 'SubscriptionEnded' FROM push_subscriptions;

CREATE TABLE push_deliveries (
  event_id INTEGER NOT NULL REFERENCES event_sessions (event_id) ON DELETE CASCADE,
  push_subscription_id TEXT NOT NULL REFERENCES push_subscriptions (push_subscription_id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  due_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, push_subscription_id)
);

CREATE INDEX push_deliveries_due ON push_deliveries (due_at);

CREATE TABLE push_delivery_failures (
  push_subscription_id TEXT PRIMARY KEY REFERENCES push_subscriptions (push_subscription_id) ON DELETE CASCADE,
  event_id INTEGER NOT NULL,
  detail TEXT NOT NULL,
  failed_at INTEGER NOT NULL
);
