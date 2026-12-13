-- bulk-data-reviewed: one registration per connector stores its origin, recall ids, signing secret and event cursor
CREATE TABLE recall_webhooks (
  connector_id TEXT NOT NULL PRIMARY KEY REFERENCES connector_names (connector_id) ON DELETE CASCADE,
  origin TEXT NOT NULL,
  account_id TEXT NOT NULL,
  webhook_id TEXT NOT NULL,
  secret TEXT NOT NULL,
  cursor INTEGER NOT NULL
);
