-- bulk-data-reviewed: each room wait keeps the refused box sizes no other refused size of that wait fits inside
CREATE TABLE subscription_room_wait_sizes (
  subscription_id TEXT NOT NULL REFERENCES subscription_room_waits (subscription_id) ON DELETE CASCADE,
  box_memory_mib INTEGER NOT NULL CHECK (box_memory_mib > 0),
  box_disk_mib INTEGER NOT NULL CHECK (box_disk_mib > 0),
  PRIMARY KEY (subscription_id, box_memory_mib, box_disk_mib)
);
