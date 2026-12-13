-- bulk-data-reviewed: the trigger deletes at most the one consumed room signal of the subscription that starts a wait
CREATE TRIGGER subscription_room_waits_clear_consumed_signal AFTER INSERT ON subscription_room_waits
BEGIN
  DELETE FROM subscription_room_signals WHERE subscription_id = NEW.subscription_id
    AND signal_event_id <= (SELECT cursor_event_id FROM subscriptions WHERE subscription_id = NEW.subscription_id);
END;
