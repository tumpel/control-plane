-- bulk-data-reviewed: a crew id and one HTTPS URL of at most 2,048 bytes per subscription
ALTER TABLE subscriptions ADD COLUMN crew_id TEXT REFERENCES crews (crew_id) ON DELETE SET NULL;
ALTER TABLE subscriptions ADD COLUMN spine_item TEXT;
CREATE INDEX subscriptions_crew ON subscriptions (crew_id, created_at, subscription_id) WHERE crew_id IS NOT NULL;
