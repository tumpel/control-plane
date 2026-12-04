-- bulk-data-reviewed: one key per capacity signal a subscription has not yet completed a delivery for
CREATE TABLE subscription_room_signals_next (
  subscription_id TEXT NOT NULL REFERENCES subscriptions (subscription_id) ON DELETE CASCADE,
  signal_event_id INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, signal_event_id)
);
INSERT INTO subscription_room_signals_next (subscription_id, signal_event_id)
  SELECT subscription_id, signal_event_id FROM subscription_room_signals;
DELETE FROM subscription_room_waits WHERE subscription_id IN (SELECT subscription_id FROM subscription_room_signals);
DROP TABLE subscription_room_signals;
ALTER TABLE subscription_room_signals_next RENAME TO subscription_room_signals;
