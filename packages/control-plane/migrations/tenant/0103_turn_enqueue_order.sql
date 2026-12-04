ALTER TABLE turns ADD COLUMN enqueue_seq INTEGER NOT NULL DEFAULT 0;
UPDATE turns SET enqueue_seq = (
  SELECT ordered.seq FROM (
    SELECT turn_id, ROW_NUMBER() OVER (ORDER BY created_at, turn_id) AS seq FROM turns
  ) AS ordered WHERE ordered.turn_id = turns.turn_id
);
CREATE UNIQUE INDEX turns_enqueue_seq ON turns (enqueue_seq);
ALTER TABLE subscription_turns ADD COLUMN handed_off INTEGER NOT NULL DEFAULT 0 CHECK (handed_off IN (0, 1));
