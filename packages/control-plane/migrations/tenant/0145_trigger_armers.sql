-- bulk-data-reviewed: stable ids for the trigger and the session that armed it
CREATE TABLE trigger_armers (
  trigger_id TEXT PRIMARY KEY NOT NULL REFERENCES triggers (trigger_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions (session_id) ON DELETE CASCADE
);

DELETE FROM triggers WHERE trigger_id IN (
  SELECT target.trigger_id FROM trigger_session_targets AS target
  JOIN sessions AS session ON session.session_id = target.session_id
  WHERE session.state = 'Archived'
    OR (session.state = 'Stopped'
      AND EXISTS (
        SELECT 1 FROM subscriptions AS sub JOIN subscription_ends USING (subscription_id)
        WHERE sub.session_id = session.session_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM subscriptions AS sub LEFT JOIN subscription_ends USING (subscription_id)
        WHERE sub.session_id = session.session_id AND subscription_ends.subscription_id IS NULL
      ))
);
