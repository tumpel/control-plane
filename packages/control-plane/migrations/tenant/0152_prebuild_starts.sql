-- bulk-data-reviewed: one row per prebuild a session miss or a base-image release started, holding ids, a release version and a timestamp
CREATE TABLE prebuild_session_misses (
  prebuild_id TEXT PRIMARY KEY NOT NULL REFERENCES prebuilds (prebuild_id),
  session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE prebuild_release_starts (
  prebuild_id TEXT PRIMARY KEY NOT NULL REFERENCES prebuilds (prebuild_id),
  release_version TEXT NOT NULL,
  superseded_prebuild_id TEXT NOT NULL REFERENCES prebuilds (prebuild_id),
  created_at INTEGER NOT NULL
);
