INSERT INTO snapshot_deletions (storage_key, attempts, retry_at)
SELECT storage_key, 0, 0 FROM snapshots
WHERE session_id IN (SELECT session_id FROM prebuild_sessions)
ON CONFLICT (storage_key) DO UPDATE SET attempts = 0, retry_at = 0;

DELETE FROM snapshots
WHERE session_id IN (SELECT session_id FROM prebuild_sessions);

DROP TABLE turn_prebuild_layers;
DROP TABLE session_prebuild_layers;
DROP TABLE session_layer_absences;
DROP TABLE prebuild_layers;
DROP TABLE prebuild_failures;
DROP TABLE prebuild_sessions;
DROP TABLE prebuilds;
