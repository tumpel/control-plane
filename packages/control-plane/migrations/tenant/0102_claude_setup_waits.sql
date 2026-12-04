-- bulk-data-reviewed: claude_setup_waits holds one id per Claude setup whose box waits for evicted idle boxes to free room
CREATE TABLE claude_setup_waits (
  claude_setup_id TEXT PRIMARY KEY REFERENCES claude_setups (claude_setup_id)
);
