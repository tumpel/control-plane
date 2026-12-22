-- bulk-data-reviewed: cancelled_start_deliveries holds the session, trigger and delivery id of one start cancelled before a host took it, deleted with its trigger
CREATE TABLE cancelled_start_deliveries (
  session_id TEXT PRIMARY KEY,
  trigger_id TEXT NOT NULL REFERENCES triggers (trigger_id) ON DELETE CASCADE,
  delivery_id TEXT NOT NULL,
  UNIQUE (trigger_id, delivery_id)
);
