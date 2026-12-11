-- bulk-data-reviewed: at most four tool ids per persona.
CREATE TABLE persona_tools (
  persona_id TEXT NOT NULL REFERENCES personas (persona_id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  tool_id TEXT NOT NULL,
  PRIMARY KEY (persona_id, position),
  UNIQUE (persona_id, tool_id)
);
