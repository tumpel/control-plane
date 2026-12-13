ALTER TABLE claude_setups ADD COLUMN box_memory_mib INTEGER NOT NULL DEFAULT 4096 CHECK (box_memory_mib > 0);
ALTER TABLE claude_setups ADD COLUMN box_disk_mib INTEGER NOT NULL DEFAULT 32768 CHECK (box_disk_mib > 0);
