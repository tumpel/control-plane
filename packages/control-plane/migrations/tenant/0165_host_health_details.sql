-- bulk-data-reviewed: detail holds one sentence for a host that reports why it is not healthy, one row per host, gone with its next healthy report
CREATE TABLE host_health_details (
  host_id TEXT PRIMARY KEY NOT NULL REFERENCES host_reports (host_id) ON DELETE CASCADE,
  detail TEXT NOT NULL
);
