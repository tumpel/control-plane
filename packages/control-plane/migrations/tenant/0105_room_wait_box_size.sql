-- bulk-data-reviewed: each room wait keeps a flag, the refused box sizes per image architecture, and the host a stranded send waits for
ALTER TABLE subscription_room_waits ADD COLUMN sized INTEGER NOT NULL DEFAULT 0;
CREATE TABLE subscription_room_wait_sizes (
  subscription_id TEXT NOT NULL REFERENCES subscription_room_waits (subscription_id) ON DELETE CASCADE,
  architecture TEXT NOT NULL,
  box_memory_mib INTEGER NOT NULL CHECK (box_memory_mib > 0),
  box_disk_mib INTEGER NOT NULL CHECK (box_disk_mib > 0),
  PRIMARY KEY (subscription_id, architecture, box_memory_mib, box_disk_mib)
);
CREATE TABLE subscription_room_wait_hosts (
  subscription_id TEXT NOT NULL REFERENCES subscription_room_waits (subscription_id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  PRIMARY KEY (subscription_id, host_id)
);
