-- bulk-data-reviewed: one row per subscription holding the event id of its pending capacity signal
CREATE TABLE subscription_room_signals_next (
  subscription_id TEXT PRIMARY KEY REFERENCES subscriptions (subscription_id) ON DELETE CASCADE,
  signal_event_id INTEGER NOT NULL
);
INSERT INTO subscription_room_signals_next (subscription_id, signal_event_id)
  SELECT subscription_id, signal_event_id FROM subscription_room_signals;
DELETE FROM subscription_room_waits WHERE subscription_id IN (SELECT subscription_id FROM subscription_room_signals);
DROP TABLE subscription_room_signals;
ALTER TABLE subscription_room_signals_next RENAME TO subscription_room_signals;
