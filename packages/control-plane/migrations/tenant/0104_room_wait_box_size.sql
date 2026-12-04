-- bulk-data-reviewed: each room wait keeps a flag and, per host it can run on, the refused box sizes and that host's memory oversubscription percent
ALTER TABLE subscription_room_waits ADD COLUMN sized INTEGER NOT NULL DEFAULT 0;
CREATE TABLE subscription_room_wait_hosts (
  subscription_id TEXT NOT NULL REFERENCES subscription_room_waits (subscription_id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  box_memory_mib INTEGER NOT NULL CHECK (box_memory_mib > 0),
  box_disk_mib INTEGER NOT NULL CHECK (box_disk_mib > 0),
  memory_oversubscription_percent INTEGER NOT NULL CHECK (memory_oversubscription_percent >= 0),
  PRIMARY KEY (subscription_id, host_id, box_memory_mib, box_disk_mib)
);
