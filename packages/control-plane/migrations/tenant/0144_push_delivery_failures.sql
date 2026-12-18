-- bulk-data-reviewed: detail is one short push-service failure message per subscription, so the table holds a fixed small number of rows bounded by the subscription count.
CREATE TABLE push_delivery_failures (
  push_subscription_id TEXT PRIMARY KEY REFERENCES push_subscriptions (push_subscription_id) ON DELETE CASCADE,
  event_id INTEGER NOT NULL,
  detail TEXT NOT NULL,
  failed_at INTEGER NOT NULL
);
