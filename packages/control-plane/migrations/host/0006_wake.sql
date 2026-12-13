CREATE TABLE wake (
  wake_id INTEGER PRIMARY KEY CHECK (wake_id = 1),
  wake_generation INTEGER NOT NULL CHECK (wake_generation >= 0),
  forwarded_generation INTEGER NOT NULL CHECK (forwarded_generation >= 0 AND forwarded_generation <= wake_generation)
);
INSERT INTO wake (wake_id, wake_generation, forwarded_generation) VALUES (1, 0, 0);
