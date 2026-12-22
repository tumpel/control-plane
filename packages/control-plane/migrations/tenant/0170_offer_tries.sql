-- bulk-data-reviewed: one row per turn that waits after a failed try, holding its id
CREATE TABLE offer_tries (
  turn_id TEXT PRIMARY KEY,
  failed_tries INTEGER NOT NULL
);
