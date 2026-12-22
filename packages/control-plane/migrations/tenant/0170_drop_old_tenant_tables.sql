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

DROP TRIGGER queued_starts_failed_delete;

DROP TABLE session_box_memory;
DROP TABLE session_box_disk;
DROP TABLE session_box_retention;
DROP TABLE suspended_disks;
DROP TABLE session_issues;
DROP TABLE session_origins;
DROP TABLE session_trigger_origins;
DROP TABLE session_spine_items;
DROP TABLE session_failures;
DROP TABLE box_suspends;
DROP TABLE person_stops;
DROP TABLE session_prebuild_opt_outs;
DROP TABLE session_prebuild_absences;
DROP TABLE session_prebuild_checkouts;
DROP TABLE session_prebuild_offers;
DROP TABLE session_lifecycle_dues;
DROP TABLE session_connectors;
DROP TABLE recall_wakes;
DROP TABLE rate_limit_wake_retries;
DROP TABLE snapshots;
DROP TABLE snapshot_failures;
DROP TABLE stop_failures;
DROP TABLE session_tags;
DROP TABLE turn_resends;
DROP TABLE turn_folds;
DROP TABLE turn_cancels;
DROP TABLE turn_callers;
DROP TABLE turn_goals;
DROP TABLE turn_warnings;
DROP TABLE turn_models;
DROP TABLE turn_full_images;
DROP TABLE turn_layered_images;
DROP TABLE turn_trigger_origins;
DROP TABLE credential_handover_holders;
DROP TABLE snapshot_requests;
DROP TABLE subscription_turns;
DROP TABLE subscription_idle_wake_turns;
DROP TABLE steers;
DROP TABLE event_sessions;
DROP TABLE subscription_events;
DROP TABLE subscription_crew_tags;
DROP TABLE subscription_actives;
DROP TABLE subscription_requested_pauses;
DROP TABLE subscription_delivery_failed_pauses;
DROP TABLE subscription_credit_exhausted_pauses;
DROP TABLE subscription_crew_failing_pauses;
DROP TABLE subscription_starts_refused_pauses;
DROP TABLE subscription_ends;
DROP TABLE subscription_idle_signals;
DROP TABLE subscription_room_signals;
DROP TABLE subscription_session_failures;
DROP TABLE subscription_room_wait_hosts;
DROP TABLE subscription_room_wait_sizes;
DROP TABLE trigger_session_targets;
DROP TABLE trigger_handovers;
DROP TABLE trigger_armers;
DROP TABLE pending_discards;
DROP TABLE configuration_prebuild_layers;
DROP TABLE configuration_prebuild_failures;
DROP TABLE session_prebuild_boots;
DROP TABLE rate_limit_wakes;
DROP TABLE turn_failures;
DROP TABLE credential_handovers;
DROP TABLE events;
DROP TABLE subscription_room_waits;
DROP TABLE configuration_prebuilds;
DROP TABLE turns;
DROP TABLE subscriptions;
DROP TABLE sessions;
