-- bulk-data-reviewed: one row per schedule, and timing and work are small descriptions that the contract bounds
CREATE TABLE clock_schedules (
  tenant_id TEXT NOT NULL REFERENCES tenants (tenant_id),
  name TEXT NOT NULL,
  timing TEXT NOT NULL CHECK (json_valid(timing)),
  work TEXT NOT NULL CHECK (json_valid(work)),
  ring_id TEXT NOT NULL,
  next_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, name)
);
