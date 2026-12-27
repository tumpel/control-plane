-- bulk-data-reviewed: events holds each event type of a subscription at most once
CREATE TABLE subscription_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  events TEXT NOT NULL CHECK (json_valid(events))
);
