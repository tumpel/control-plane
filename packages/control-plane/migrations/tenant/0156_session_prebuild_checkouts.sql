CREATE TABLE session_prebuild_checkouts (
  session_id TEXT PRIMARY KEY REFERENCES session_prebuild_boots (session_id) ON DELETE CASCADE,
  input_digest TEXT NOT NULL
);
