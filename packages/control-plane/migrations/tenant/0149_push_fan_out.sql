-- bulk-data-reviewed: one bounded decision payload per pushed event, device and principal ids, repository metadata and timestamps
CREATE TABLE push_subscription_retirements (
  push_subscription_id TEXT PRIMARY KEY NOT NULL REFERENCES push_subscriptions (push_subscription_id) ON DELETE CASCADE,
  retired_at INTEGER NOT NULL
);

CREATE TABLE push_events (
  event_id INTEGER PRIMARY KEY NOT NULL,
  principal_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  payload TEXT NOT NULL,
  event_created_at INTEGER NOT NULL
);

CREATE TABLE push_event_deliveries (
  event_id INTEGER NOT NULL REFERENCES push_events (event_id) ON DELETE CASCADE,
  push_subscription_id TEXT NOT NULL REFERENCES push_subscriptions (push_subscription_id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL CHECK (attempts BETWEEN 0 AND 10),
  due_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, push_subscription_id)
);

CREATE INDEX push_event_deliveries_due ON push_event_deliveries (due_at);
