INSERT OR IGNORE INTO snapshot_deletions (storage_key, attempts, retry_at)
SELECT storage_key, 0, 1 FROM snapshots
WHERE storage_key NOT IN (
  SELECT json_extract(e.value, '$.storageKey') FROM session_records r, json_each(r.details, '$.snapshots') e
  UNION ALL
  SELECT json_extract(details, '$.layer.storageKey') FROM prebuild_records
  WHERE json_extract(details, '$.layer') IS NOT NULL
);

-- the delete of a tenant's packs waits while a session still wakes from a snapshot in the pack format
INSERT OR IGNORE INTO snapshot_deletions (storage_key, attempts, retry_at)
SELECT DISTINCT substr(storage_key, 1, instr(storage_key, '/')) || 'packs/', 0, 1 FROM snapshots
WHERE storage_key LIKE '%/snapshots/%';

-- an alarm takes no time of 0, so a deletion that 0154 queued at 0 keeps the tenant from opening
UPDATE snapshot_deletions SET retry_at = 1 WHERE retry_at = 0;

DELETE FROM triggers WHERE trigger_id IN (
  SELECT trigger_id FROM trigger_session_targets UNION SELECT trigger_id FROM trigger_handovers
);

DELETE FROM trigger_firings WHERE trigger_id NOT IN (
  SELECT trigger_id FROM triggers UNION ALL SELECT trigger_id FROM wake_schedules
);

CREATE TRIGGER triggers_delete_firings AFTER DELETE ON triggers
BEGIN
  DELETE FROM trigger_firings WHERE trigger_id = OLD.trigger_id;
END;

CREATE TRIGGER wake_schedules_delete_firings AFTER DELETE ON wake_schedules
BEGIN
  DELETE FROM trigger_firings WHERE trigger_id = OLD.trigger_id;
END;

-- it deletes from the old event_sessions, which nothing reads
DROP TRIGGER queued_starts_failed_delete;
