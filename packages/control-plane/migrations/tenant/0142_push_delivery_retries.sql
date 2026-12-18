-- bulk-data-reviewed: bounded decision payloads and failure details, device and principal ids, repository metadata and timestamps
INSERT OR IGNORE INTO push_subscription_events (push_subscription_id, event)
SELECT push_subscription_id, 'SubscriptionPaused' FROM push_subscriptions;
INSERT OR IGNORE INTO push_subscription_events (push_subscription_id, event)
SELECT push_subscription_id, 'SubscriptionEnded' FROM push_subscriptions;

ALTER TABLE push_subscriptions ADD COLUMN disabled_at INTEGER;

CREATE TABLE push_deliveries (
  event_id INTEGER NOT NULL,
  push_subscription_id TEXT NOT NULL REFERENCES push_subscriptions (push_subscription_id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  payload TEXT NOT NULL,
  event_created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  due_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, push_subscription_id)
);

CREATE INDEX push_deliveries_due ON push_deliveries (due_at);

CREATE TABLE push_delivery_failures (
  push_subscription_id TEXT NOT NULL REFERENCES push_subscriptions (push_subscription_id) ON DELETE CASCADE,
  event_id INTEGER NOT NULL,
  detail TEXT NOT NULL,
  failed_at INTEGER NOT NULL,
  PRIMARY KEY (push_subscription_id, event_id)
);
