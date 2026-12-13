-- bulk-data-reviewed: one cron expression and time zone, or one time, per schedule; ids and timestamps otherwise
CREATE TABLE triggers_next (
  trigger_id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL CHECK (source IN ('GitHub', 'Connector', 'Schedule')),
  persona_id TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE trigger_conditions_next (
  trigger_id TEXT NOT NULL REFERENCES triggers_next (trigger_id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  field TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (trigger_id, position, value)
);

CREATE TABLE trigger_session_targets_next (
  trigger_id TEXT PRIMARY KEY REFERENCES triggers_next (trigger_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions (session_id)
);

CREATE TABLE trigger_github_events_next (
  trigger_id TEXT PRIMARY KEY REFERENCES triggers_next (trigger_id) ON DELETE CASCADE,
  event TEXT NOT NULL CHECK (event IN ('issues', 'pull_request', 'push', 'status', 'check_suite', 'pull_request_review'))
);

INSERT INTO triggers_next (trigger_id, name, source, persona_id, model, prompt, principal_id, created_at, updated_at)
  SELECT trigger_id, name, source, persona_id, model, prompt, principal_id, created_at, updated_at FROM triggers;

INSERT INTO trigger_conditions_next (trigger_id, position, field, value)
  SELECT trigger_id, position, field, value FROM trigger_conditions;

INSERT INTO trigger_session_targets_next (trigger_id, session_id)
  SELECT trigger_id, session_id FROM trigger_session_targets;

INSERT INTO trigger_github_events_next (trigger_id, event)
  SELECT trigger_id, event FROM triggers;

DROP TABLE trigger_conditions;
DROP TABLE trigger_session_targets;
DROP TABLE triggers;

ALTER TABLE triggers_next RENAME TO triggers;
ALTER TABLE trigger_conditions_next RENAME TO trigger_conditions;
ALTER TABLE trigger_session_targets_next RENAME TO trigger_session_targets;
ALTER TABLE trigger_github_events_next RENAME TO trigger_github_events;

CREATE INDEX trigger_session_targets_session ON trigger_session_targets (session_id);

CREATE TABLE trigger_cron_schedules (
  trigger_id TEXT PRIMARY KEY REFERENCES triggers (trigger_id) ON DELETE CASCADE,
  expression TEXT NOT NULL,
  time_zone TEXT NOT NULL
);

CREATE TABLE trigger_at_schedules (
  trigger_id TEXT PRIMARY KEY REFERENCES triggers (trigger_id) ON DELETE CASCADE,
  at TEXT NOT NULL
);

CREATE TABLE trigger_schedule_dues (
  trigger_id TEXT PRIMARY KEY REFERENCES triggers (trigger_id) ON DELETE CASCADE,
  due_at TEXT NOT NULL
);
CREATE INDEX trigger_schedule_dues_due ON trigger_schedule_dues (due_at);

CREATE TABLE trigger_schedule_pauses (
  trigger_id TEXT PRIMARY KEY REFERENCES triggers (trigger_id) ON DELETE CASCADE,
  paused_at INTEGER NOT NULL
);

CREATE TABLE trigger_schedule_last_runs (
  trigger_id TEXT PRIMARY KEY REFERENCES triggers (trigger_id) ON DELETE CASCADE,
  due_at TEXT NOT NULL,
  fired_at INTEGER NOT NULL
);

CREATE TABLE trigger_start_repositories (
  trigger_id TEXT PRIMARY KEY REFERENCES triggers (trigger_id) ON DELETE CASCADE,
  repository TEXT NOT NULL
);

CREATE TABLE trigger_handovers (
  trigger_id TEXT PRIMARY KEY REFERENCES triggers (trigger_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions (session_id)
);
CREATE INDEX trigger_handovers_session ON trigger_handovers (session_id);
