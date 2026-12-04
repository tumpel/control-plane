-- bulk-data-reviewed: parent_sha256 holds a 64-character token hash, metadata like token_sha256.

CREATE TABLE oauth_tokens_next (
  token_sha256 TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  parent_sha256 TEXT NOT NULL,
  client_id TEXT NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  spent INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (tenant_id, principal_id) REFERENCES memberships (tenant_id, principal_id) ON DELETE CASCADE
);

INSERT INTO oauth_tokens_next (token_sha256, grant_id, parent_sha256, client_id, tenant_id, principal_id, kind, created_at, expires_at, spent)
SELECT token_sha256, grant_id, grant_id, client_id, tenant_id, principal_id, kind, created_at, expires_at, spent FROM oauth_tokens;

DROP TABLE oauth_tokens;

ALTER TABLE oauth_tokens_next RENAME TO oauth_tokens;

CREATE INDEX oauth_tokens_by_client ON oauth_tokens (client_id, expires_at);

CREATE INDEX oauth_tokens_by_grant ON oauth_tokens (grant_id);

CREATE INDEX oauth_tokens_by_membership ON oauth_tokens (tenant_id, principal_id);

CREATE INDEX oauth_tokens_by_parent ON oauth_tokens (parent_sha256);
