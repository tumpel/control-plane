-- bulk-data-reviewed: parent_sha256 holds a 64-character token digest and nonce a 43-character random salt, metadata like token_sha256.
CREATE TABLE oauth_refresh_rotations (
  parent_sha256 TEXT PRIMARY KEY REFERENCES oauth_tokens (token_sha256) ON DELETE CASCADE,
  nonce TEXT NOT NULL
);
