-- bulk-data-reviewed: metric is a metric name of at most 64 characters and kind is a two-value enum
CREATE TABLE metric_kinds (
  metric TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('Sample', 'Turn'))
);
