-- bulk-data-reviewed: a crew's arbiter row holds two ids.
CREATE TABLE crew_arbiters (
  crew_id TEXT PRIMARY KEY REFERENCES crews (crew_id) ON DELETE CASCADE,
  arbiter_id TEXT NOT NULL REFERENCES arbiters (arbiter_id)
);
CREATE INDEX crew_arbiters_by_arbiter ON crew_arbiters (arbiter_id, crew_id);
