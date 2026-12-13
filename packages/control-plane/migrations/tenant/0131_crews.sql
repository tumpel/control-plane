-- bulk-data-reviewed: a crew holds ids and a name.
CREATE TABLE crews (
  crew_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL UNIQUE,
  foreman_persona_id TEXT NOT NULL REFERENCES personas (persona_id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- bulk-data-reviewed: bounded crew members hold ids, a model name and one Summary line.
CREATE TABLE crew_members (
  crew_id TEXT NOT NULL REFERENCES crews (crew_id) ON DELETE CASCADE,
  persona_id TEXT NOT NULL REFERENCES personas (persona_id),
  model TEXT NOT NULL,
  description TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (crew_id, persona_id, model),
  UNIQUE (crew_id, position)
);
CREATE INDEX crew_members_by_persona ON crew_members (persona_id, crew_id);
