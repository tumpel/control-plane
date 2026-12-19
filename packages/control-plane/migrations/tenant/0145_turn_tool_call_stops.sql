ALTER TABLE turns ADD COLUMN stopped_at_tool_call INTEGER NOT NULL DEFAULT 0 CHECK (stopped_at_tool_call IN (0, 1));
