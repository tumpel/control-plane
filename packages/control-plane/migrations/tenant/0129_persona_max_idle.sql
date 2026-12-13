-- bulk-data-reviewed: persona id only
CREATE TABLE persona_max_idle (
  persona_id TEXT PRIMARY KEY REFERENCES personas (persona_id) ON DELETE CASCADE,
  max_idle_seconds INTEGER NOT NULL CHECK (max_idle_seconds >= 0)
);
