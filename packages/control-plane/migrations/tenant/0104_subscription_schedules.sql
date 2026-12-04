-- bulk-data-reviewed: one row per scheduled subscription holding a bounded cron expression and time zone name
CREATE TABLE subscription_schedules (
  subscription_id TEXT PRIMARY KEY REFERENCES subscriptions (subscription_id) ON DELETE CASCADE,
  cron TEXT NOT NULL CHECK (length(cron) BETWEEN 1 AND 100),
  time_zone TEXT NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64)
);

CREATE TABLE subscription_armed_ticks (
  subscription_id TEXT PRIMARY KEY REFERENCES subscription_schedules (subscription_id) ON DELETE CASCADE,
  tick_at INTEGER NOT NULL
);
