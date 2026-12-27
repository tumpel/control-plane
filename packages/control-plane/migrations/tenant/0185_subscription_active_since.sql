ALTER TABLE subscription_records ADD COLUMN active_since_event_id INTEGER NOT NULL DEFAULT 0;
ALTER TABLE queued_start_subscriptions ADD COLUMN active_since_event_id INTEGER NOT NULL DEFAULT 0;
