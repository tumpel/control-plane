-- bulk-data-reviewed: one configuration per onboarded repository and a few prebuilds, base images and session rows, each holding ids, digests, states, short details and timestamps
CREATE TABLE prebuild_configurations (
  prebuild_configuration_id TEXT PRIMARY KEY,
  repository TEXT NOT NULL UNIQUE,
  branch TEXT NOT NULL,
  automatic_builds INTEGER NOT NULL CHECK (automatic_builds IN (0, 1)),
  rebuild_on_base_image_change INTEGER NOT NULL CHECK (rebuild_on_base_image_change IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('Pending', 'Active', 'Inactive', 'Failing', 'Failed')),
  failed_builds INTEGER NOT NULL CHECK (failed_builds >= 0),
  principal_id TEXT NOT NULL,
  onboarded_at TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE prebuild_configuration_secret_sets (
  prebuild_configuration_id TEXT NOT NULL REFERENCES prebuild_configurations (prebuild_configuration_id) ON DELETE CASCADE,
  secret_set_id TEXT NOT NULL REFERENCES secret_sets (secret_set_id),
  position INTEGER NOT NULL,
  PRIMARY KEY (prebuild_configuration_id, secret_set_id),
  UNIQUE (prebuild_configuration_id, position)
);

CREATE TABLE prebuild_configuration_failures (
  prebuild_configuration_id TEXT PRIMARY KEY REFERENCES prebuild_configurations (prebuild_configuration_id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (reason IN ('BuildFailed', 'ConfigInvalid', 'ConfigRemoved', 'CacheKeyMissing', 'BaseImageGone')),
  detail TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE prebuild_configuration_failed_keys (
  prebuild_configuration_id TEXT PRIMARY KEY REFERENCES prebuild_configuration_failures (prebuild_configuration_id) ON DELETE CASCADE,
  input_digest TEXT NOT NULL,
  guest_image_digest TEXT NOT NULL
);

CREATE TABLE prebuild_key_reads (
  prebuild_configuration_id TEXT PRIMARY KEY REFERENCES prebuild_configurations (prebuild_configuration_id) ON DELETE CASCADE,
  started_by TEXT NOT NULL,
  due_at INTEGER NOT NULL
);

CREATE INDEX prebuild_key_reads_due_at ON prebuild_key_reads (due_at);

CREATE TABLE configuration_prebuilds (
  prebuild_id TEXT PRIMARY KEY,
  prebuild_configuration_id TEXT NOT NULL REFERENCES prebuild_configurations (prebuild_configuration_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL UNIQUE REFERENCES sessions (session_id),
  branch TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  guest_image_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('Dispatched', 'Building', 'Converting', 'Done', 'Failed')),
  started_by TEXT NOT NULL,
  started_at TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE configuration_prebuild_layers (
  prebuild_id TEXT PRIMARY KEY REFERENCES configuration_prebuilds (prebuild_id) ON DELETE CASCADE,
  storage_key TEXT NOT NULL UNIQUE,
  layer_digest TEXT NOT NULL,
  layer_size_bytes INTEGER NOT NULL,
  finished_at TEXT NOT NULL
);

CREATE TABLE configuration_prebuild_failures (
  prebuild_id TEXT PRIMARY KEY REFERENCES configuration_prebuilds (prebuild_id) ON DELETE CASCADE,
  phase TEXT NOT NULL CHECK (phase IN ('Dispatch', 'Build', 'Upload', 'Conversion')),
  detail TEXT NOT NULL,
  fix TEXT NOT NULL,
  finished_at TEXT NOT NULL
);

CREATE TABLE prebuild_base_images (
  image_digest TEXT PRIMARY KEY,
  kernel_digest TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  released_at INTEGER NOT NULL
);

CREATE TABLE prebuild_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  failure_limit INTEGER NOT NULL CHECK (failure_limit >= 1),
  kept_base_images INTEGER NOT NULL CHECK (kept_base_images >= 1),
  max_secret_sets INTEGER NOT NULL CHECK (max_secret_sets >= 0)
);

CREATE TABLE session_prebuild_opt_outs (
  session_id TEXT PRIMARY KEY REFERENCES sessions (session_id) ON DELETE CASCADE
);

CREATE TABLE session_prebuild_boots (
  session_id TEXT PRIMARY KEY REFERENCES sessions (session_id) ON DELETE CASCADE,
  prebuild_id TEXT NOT NULL,
  layer_digest TEXT NOT NULL,
  key_input_digest TEXT NOT NULL
);

CREATE TABLE session_prebuild_absences (
  session_id TEXT PRIMARY KEY REFERENCES sessions (session_id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (reason IN ('BuildsPrebuild', 'HostNotAmd64', 'HostOutdated', 'NotOnboarded', 'Pending', 'Inactive', 'Failing', 'Failed', 'NoPrebuildYet', 'NoPrebuildRequested')),
  detail TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
