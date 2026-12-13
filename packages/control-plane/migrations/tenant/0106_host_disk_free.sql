-- bulk-data-reviewed: host_id is the key of the host report the free disk sample belongs to
CREATE TABLE host_disk_free (
  host_id TEXT PRIMARY KEY REFERENCES host_reports (host_id) ON DELETE CASCADE,
  disk_available_mib INTEGER NOT NULL CHECK (disk_available_mib >= 0),
  disk_floor_mib INTEGER NOT NULL CHECK (disk_floor_mib > 0)
);
