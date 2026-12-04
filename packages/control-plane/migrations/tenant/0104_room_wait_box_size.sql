-- bulk-data-reviewed: two sizes per room wait, the smallest refused box the wait answers
ALTER TABLE subscription_room_waits ADD COLUMN box_memory_mib INTEGER NOT NULL DEFAULT 0 CHECK (box_memory_mib >= 0);
ALTER TABLE subscription_room_waits ADD COLUMN box_disk_mib INTEGER NOT NULL DEFAULT 0 CHECK (box_disk_mib >= 0);
