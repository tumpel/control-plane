-- bulk-data-reviewed: one registration per connector holds the sender's id, its delete address, the sealed signing secret or one bounded failure, and at most 1000 event names from the sender's catalog
CREATE TABLE connector_webhooks (
  connector_id TEXT PRIMARY KEY NOT NULL REFERENCES connector_names (connector_id) ON DELETE CASCADE,
  connected_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE connector_webhook_registrations (
  connector_id TEXT PRIMARY KEY NOT NULL REFERENCES connector_webhooks (connector_id) ON DELETE CASCADE,
  registration_id TEXT NOT NULL,
  delete_url TEXT NOT NULL,
  secret_sealed TEXT NOT NULL
);

CREATE TABLE connector_webhook_failures (
  connector_id TEXT PRIMARY KEY NOT NULL REFERENCES connector_webhooks (connector_id) ON DELETE CASCADE,
  detail TEXT NOT NULL
);

CREATE TABLE connector_webhook_events (
  connector_id TEXT NOT NULL REFERENCES connector_webhooks (connector_id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  PRIMARY KEY (connector_id, event)
);

CREATE TABLE trigger_connector_events (
  trigger_id TEXT PRIMARY KEY NOT NULL REFERENCES triggers (trigger_id) ON DELETE CASCADE,
  connector_id TEXT NOT NULL REFERENCES connector_names (connector_id),
  event TEXT NOT NULL
);
CREATE INDEX trigger_connector_events_connector ON trigger_connector_events (connector_id, event);
