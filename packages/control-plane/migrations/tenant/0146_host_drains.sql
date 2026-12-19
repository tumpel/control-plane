-- bulk-data-reviewed: one row per host under revocation, holding its id, display name and revoke deadline
CREATE TABLE host_drains (
  host_id TEXT PRIMARY KEY,
  host_name TEXT NOT NULL,
  revoke_at INTEGER NOT NULL
);
