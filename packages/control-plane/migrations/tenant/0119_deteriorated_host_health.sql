-- bulk-data-reviewed: reported_health is a three-value enum the host reports in each heartbeat
ALTER TABLE host_reports ADD COLUMN health TEXT NOT NULL DEFAULT 'Healthy' CHECK (health IN ('Healthy', 'RateLimited', 'Deteriorated'));
UPDATE host_reports SET health = reported_health;
ALTER TABLE host_reports DROP COLUMN reported_health;
ALTER TABLE host_reports RENAME COLUMN health TO reported_health;
