-- bulk-data-reviewed: each wake stores connector and session ids and one bounded refusal
CREATE TABLE recall_wakes (
  connector_id TEXT NOT NULL REFERENCES recall_webhooks (connector_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions (session_id) ON DELETE CASCADE,
  refusal TEXT CHECK (refusal IS NULL OR json_valid(refusal)),
  PRIMARY KEY (connector_id, seq, session_id)
);
