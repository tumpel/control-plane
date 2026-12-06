-- bulk-data-reviewed: each session can hold one HTTPS URI of at most 2,048 bytes
CREATE TABLE session_spine_items (
  session_id TEXT NOT NULL PRIMARY KEY REFERENCES sessions (session_id) ON DELETE CASCADE,
  spine_item TEXT NOT NULL
);
