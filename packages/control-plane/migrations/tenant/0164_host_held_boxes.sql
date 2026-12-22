-- bulk-data-reviewed: host_held_boxes holds one session or Claude setup id for each box a host reports, bounded by the host's box slots
CREATE TABLE host_held_boxes (
  host_id TEXT NOT NULL REFERENCES host_reports (host_id) ON DELETE CASCADE,
  holder_id TEXT NOT NULL,
  PRIMARY KEY (host_id, holder_id)
);
