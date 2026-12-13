-- bulk-data-reviewed: bounded persona bindings hold ids only.
CREATE TABLE persona_secret_sets (
  persona_id TEXT NOT NULL REFERENCES personas (persona_id) ON DELETE CASCADE,
  secret_set_id TEXT NOT NULL REFERENCES secret_sets (secret_set_id),
  PRIMARY KEY (persona_id, secret_set_id)
);

CREATE INDEX persona_secret_sets_by_set ON persona_secret_sets (secret_set_id, persona_id);

INSERT INTO persona_secret_sets (persona_id, secret_set_id)
SELECT persona_id, secret_set_id FROM personas;

DROP INDEX personas_secret_set;
ALTER TABLE personas DROP COLUMN secret_set_id;
