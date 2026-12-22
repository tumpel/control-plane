-- bulk-data-reviewed: queued_start_deliveries holds the trigger and delivery id of one queued start, deleted with it
CREATE TABLE queued_start_deliveries (
  session_id TEXT PRIMARY KEY REFERENCES queued_starts (session_id) ON DELETE CASCADE,
  trigger_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  UNIQUE (trigger_id, delivery_id)
);
