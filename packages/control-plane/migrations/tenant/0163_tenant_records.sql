-- bulk-data-reviewed: the wide rows hold the same metadata as the tables they replace, and an event page closes at 100 events or 256 KiB
CREATE TABLE session_records (
  session_id TEXT PRIMARY KEY,
  is_open INTEGER NOT NULL CHECK (is_open IN (0, 1)), -- 0 once Archived with no open turn
  state TEXT NOT NULL,
  entered_at INTEGER NOT NULL,
  principal_id TEXT NOT NULL,
  persona_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  harness TEXT NOT NULL,
  harness_version TEXT NOT NULL,
  model TEXT NOT NULL,
  host_id TEXT NOT NULL,
  box_id TEXT NOT NULL,
  box_memory_mib INTEGER NOT NULL,
  box_disk_mib INTEGER NOT NULL,
  retained_disk_bytes INTEGER NOT NULL DEFAULT 0 CHECK ((retained_disk_bytes > 0) = (json_extract(details, '$.suspendedBox') IS NOT NULL)),
  last_line_seq INTEGER NOT NULL DEFAULT 0,
  last_turn_id TEXT NOT NULL,
  last_turn_state TEXT NOT NULL,
  last_turn_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  details TEXT NOT NULL CHECK (json_valid(details))
) WITHOUT ROWID;

CREATE TABLE session_record_names (
  name TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES session_records (session_id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE session_record_tags (
  tag TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES session_records (session_id) ON DELETE CASCADE,
  PRIMARY KEY (tag, session_id)
) WITHOUT ROWID;

CREATE TABLE turn_records (
  turn_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES session_records (session_id) ON DELETE CASCADE,
  is_open INTEGER NOT NULL CHECK (is_open IN (0, 1)),
  state TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('Waiting', 'Offered', 'Working', 'Snapshotting', 'Ended')),
  phase_at INTEGER NOT NULL,
  unheld_heartbeats INTEGER NOT NULL DEFAULT 0,
  host_id TEXT NOT NULL,
  box_id TEXT NOT NULL,
  line_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  details TEXT NOT NULL CHECK (json_valid(details))
) WITHOUT ROWID;

CREATE TABLE turn_steers (
  turn_id TEXT NOT NULL REFERENCES turn_records (turn_id) ON DELETE CASCADE,
  steer_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  delivered INTEGER NOT NULL CHECK (delivered IN (0, 1)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (turn_id, steer_id)
) WITHOUT ROWID;

CREATE TABLE event_pages (
  first_event_id INTEGER PRIMARY KEY,
  last_event_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL, -- the time of the last event in the page
  events TEXT NOT NULL CHECK (json_valid(events))
);

CREATE TABLE subscription_records (
  subscription_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES session_records (session_id) ON DELETE CASCADE,
  crew_id TEXT REFERENCES crews (crew_id) ON DELETE SET NULL,
  state TEXT NOT NULL CHECK (state IN ('Active', 'Paused', 'Ended')),
  cursor_event_id INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  goal TEXT NOT NULL,
  details TEXT NOT NULL CHECK (json_valid(details))
) WITHOUT ROWID;

CREATE TABLE subscription_record_tags (
  tag TEXT NOT NULL,
  subscription_id TEXT NOT NULL REFERENCES subscription_records (subscription_id) ON DELETE CASCADE,
  PRIMARY KEY (tag, subscription_id)
) WITHOUT ROWID;

CREATE TABLE wake_triggers (
  trigger_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES session_records (session_id) ON DELETE CASCADE,
  wake_name TEXT NOT NULL,
  name TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL CHECK (source IN ('GitHub', 'Connector')),
  event TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  details TEXT NOT NULL CHECK (json_valid(details))
) WITHOUT ROWID;

CREATE TABLE wake_schedules (
  trigger_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES session_records (session_id) ON DELETE CASCADE,
  name TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('Armed', 'Paused')),
  due_at TEXT NOT NULL, -- while Paused, the last due time or the time it was paused
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  details TEXT NOT NULL CHECK (json_valid(details))
) WITHOUT ROWID;

CREATE TABLE trigger_names ( -- of the triggers that start a session, while the old wakes still hold theirs in triggers
  trigger_id TEXT PRIMARY KEY REFERENCES triggers (trigger_id) ON DELETE CASCADE,
  name TEXT NOT NULL UNIQUE
) WITHOUT ROWID;

CREATE TABLE trigger_firings (
  trigger_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  PRIMARY KEY (trigger_id, delivery_id)
) WITHOUT ROWID;

CREATE TABLE box_discards (
  session_id TEXT NOT NULL REFERENCES session_records (session_id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  box_id TEXT NOT NULL,
  PRIMARY KEY (session_id, host_id, box_id)
) WITHOUT ROWID;

CREATE TABLE prebuild_records (
  prebuild_id TEXT PRIMARY KEY,
  prebuild_configuration_id TEXT NOT NULL REFERENCES prebuild_configurations (prebuild_configuration_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL UNIQUE REFERENCES session_records (session_id),
  branch TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  guest_image_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('Dispatched', 'Building', 'Converting', 'Done', 'Failed')),
  started_by TEXT NOT NULL,
  started_at TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  details TEXT NOT NULL CHECK (json_valid(details))
) WITHOUT ROWID;

INSERT INTO session_records
SELECT
  s.session_id,
  s.state != 'Archived',
  s.state,
  s.updated_at,
  s.principal_id,
  s.persona_id,
  s.repository,
  s.harness,
  s.harness_version,
  s.model,
  s.host_id,
  s.box_id,
  coalesce((SELECT box_memory_mib FROM session_box_memory WHERE session_id = s.session_id), s.box_memory_mib),
  coalesce((SELECT box_disk_mib FROM session_box_disk WHERE session_id = s.session_id), s.box_disk_mib),
  coalesce(disk.disk_bytes, 0),
  s.last_line_seq,
  latest.turn_id,
  CASE WHEN latest.state IN ('Offered', 'Running') THEN 'Open' ELSE latest.state END,
  latest.updated_at,
  s.created_at,
  s.updated_at,
  json_patch('{}', json_object(
    'name', s.name,
    'endpoint', s.endpoint,
    'modelSource', s.model_source,
    'boxRetention', coalesce((SELECT box_retention FROM session_box_retention WHERE session_id = s.session_id), 'Auto'),
    'tags', json((SELECT json_group_array(tag ORDER BY tag) FROM session_tags WHERE session_id = s.session_id)),
    'connectorIds', json((
      SELECT json_group_array(connector_id ORDER BY connector_id) FROM session_connectors WHERE session_id = s.session_id
    )),
    'newestTurnId', (SELECT turn_id FROM turns WHERE session_id = s.session_id ORDER BY created_at DESC, rowid DESC LIMIT 1),
    'openTurnIds', json((
      SELECT json_group_array(t.turn_id ORDER BY t.created_at, t.rowid) FROM turns t
      WHERE t.session_id = s.session_id AND (
        t.state IN ('Offered', 'Running')
        OR (s.state != 'Archived' AND EXISTS (SELECT 1 FROM turn_cancels WHERE turn_id = t.turn_id))
        OR EXISTS (SELECT 1 FROM snapshot_requests WHERE session_id = t.session_id AND turn_id = t.turn_id)
      )
    )),
    'issue', json((
      SELECT json_object('issueNumber', issue_number, 'title', title, 'htmlUrl', html_url, 'branch', branch)
      FROM session_issues WHERE session_id = s.session_id
    )),
    'origin', json((
      SELECT json_object('sessionId', origin_session_id, 'turnId', origin_turn_id)
      FROM session_origins WHERE session_id = s.session_id
    )),
    'trigger', json((
      SELECT json_object('triggerId', trigger_id, 'deliveryId', delivery_id)
      FROM session_trigger_origins WHERE session_id = s.session_id
    )),
    'spineItem', (SELECT spine_item FROM session_spine_items WHERE session_id = s.session_id),
    'failure', json((
      SELECT json_object('reason', reason, 'detail', detail) FROM session_failures WHERE session_id = s.session_id
    )),
    'suspendingBoxId', (SELECT box_id FROM box_suspends WHERE session_id = s.session_id),
    'stoppedByPerson', json(CASE WHEN EXISTS (SELECT 1 FROM person_stops WHERE session_id = s.session_id) THEN 'true' ELSE 'false' END),
    'due', json((SELECT json_object('step', step, 'dueAt', due_at) FROM session_lifecycle_dues WHERE session_id = s.session_id)),
    'suspendedBox', CASE WHEN disk.box_id IS NOT NULL THEN
      json_object('boxId', disk.box_id, 'retainedAt', disk.retained_at, 'lastUsedAt', disk.last_used_at)
    END,
    'prebuildOptOut', json(CASE WHEN EXISTS (SELECT 1 FROM session_prebuild_opt_outs WHERE session_id = s.session_id) THEN 'true' ELSE 'false' END),
    'prebuildAbsence', json((
      SELECT json_object('reason', reason, 'detail', detail, 'createdAt', created_at)
      FROM session_prebuild_absences WHERE session_id = s.session_id
    )),
    'prebuildBoot', json((
      SELECT json_object('prebuildId', prebuild_id, 'layerDigest', layer_digest, 'keyInputDigest', key_input_digest)
      FROM session_prebuild_boots WHERE session_id = s.session_id
    )),
    'checkoutDigest', (SELECT input_digest FROM session_prebuild_checkouts WHERE session_id = s.session_id),
    'snapshots', json((
      SELECT json_group_array(json_object(
        'snapshotId', snapshot_id, 'boxId', box_id, 'turnId', turn_id, 'snapshotSeq', snapshot_seq,
        'storageKey', storage_key, 'sizeBytes', size_bytes, 'createdAt', created_at, 'updatedAt', updated_at
      ) ORDER BY snapshot_seq) FROM snapshots WHERE session_id = s.session_id
    )),
    'snapshotFailures', json((
      SELECT json_group_array(json_object(
        'snapshotId', snapshot_id, 'boxId', box_id, 'turnId', turn_id, 'snapshotSeq', snapshot_seq,
        'storageKey', storage_key, 'reason', reason, 'detail', detail, 'failedAt', failed_at, 'createdAt', created_at
      ) ORDER BY snapshot_seq) FROM snapshot_failures WHERE session_id = s.session_id
    )),
    'stopFailures', json((
      SELECT json_group_array(json_object(
        'stopFailureId', stop_failure_id, 'reason', reason, 'detail', detail, 'failedAt', failed_at, 'createdAt', created_at
      ) ORDER BY created_at, stop_failure_id) FROM stop_failures WHERE session_id = s.session_id
    )),
    'resend', json((
      SELECT json_object('turnId', turn_id, 'resendAt', resend_at, 'attempts', attempts)
      FROM turn_resends WHERE session_id = s.session_id
    )),
    'recallWakes', json(coalesce(recall.wakes, '[]')),
    'rateLimitWakes', json((
      SELECT json_group_array(json_patch('{}', json_object(
        'wakeAt', w.wake_at, 'action', w.action, 'refusedAt', w.refused_at, 'attempts', w.attempts, 'dueAt', r.due_at
      )) ORDER BY w.wake_at)
      FROM rate_limit_wakes w LEFT JOIN rate_limit_wake_retries r ON r.session_id = w.session_id AND r.wake_at = w.wake_at
      WHERE w.session_id = s.session_id
    ))
  ))
FROM sessions s
LEFT JOIN turns latest ON latest.turn_id = (
  SELECT t.turn_id FROM turns t
  WHERE t.session_id = s.session_id AND NOT EXISTS (SELECT 1 FROM turn_folds WHERE turn_id = t.turn_id)
  ORDER BY t.created_at DESC, t.rowid DESC LIMIT 1
)
LEFT JOIN suspended_disks disk ON disk.session_id = s.session_id
LEFT JOIN (
  SELECT session_id, json_group_array(json_patch('{}', json_object(
    'connectorId', connector_id, 'seq', seq, 'refusal', json(refusal)
  )) ORDER BY connector_id, seq) AS wakes
  FROM recall_wakes GROUP BY session_id
) recall ON recall.session_id = s.session_id;

UPDATE session_records SET is_open = 1 WHERE is_open = 0 AND json_array_length(details, '$.openTurnIds') > 0;

INSERT INTO session_record_names
SELECT name, session_id FROM sessions WHERE name IS NOT NULL AND state != 'Archived';

INSERT INTO session_record_tags
SELECT tag, session_id FROM session_tags;

INSERT INTO turn_records
WITH ordered AS (
  SELECT
    turn_id,
    session_id,
    row_number() OVER own AS place,
    lag(turn_id) OVER own AS previous_turn_id,
    state IN ('Offered', 'Running') OR turn_id IN (SELECT turn_id FROM credential_handovers) AS hands_over
  FROM turns WINDOW own AS (PARTITION BY session_id ORDER BY created_at, rowid)
),
placed AS (
  SELECT *, max(CASE WHEN hands_over THEN place END) OVER (
    PARTITION BY session_id ORDER BY place ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
  ) AS handover_place
  FROM ordered
)
SELECT
  t.turn_id,
  t.session_id,
  t.state IN ('Offered', 'Running') OR cancel.turn_id IS NOT NULL OR request.requests IS NOT NULL,
  t.state,
  CASE
    WHEN t.state = 'Offered' AND t.offer_sent = 0 THEN 'Waiting'
    WHEN t.state = 'Offered' THEN 'Offered'
    WHEN t.state = 'Running' AND request.requests IS NOT NULL THEN 'Snapshotting'
    WHEN t.state = 'Running' THEN 'Working'
    ELSE 'Ended'
  END,
  CASE WHEN t.state = 'Running' THEN coalesce(request.created_at, t.updated_at) ELSE t.updated_at END,
  t.unheld_heartbeats,
  t.host_id,
  t.box_id,
  t.line_count,
  t.created_at,
  t.updated_at,
  t.prompt,
  json_patch('{}', json_object(
    'previousTurnId', placed.previous_turn_id,
    'previousHandoverTurnId', handed.turn_id,
    'model', coalesce(own.model, s.model),
    'modelSource', coalesce(own.model_source, s.model_source),
    'goal', goal.goal,
    'caller', json(caller.caller),
    'warning', warning.warning,
    'image', CASE
      WHEN whole.turn_id IS NOT NULL THEN json_object('kind', 'Full', 'guestImageDigest', whole.guest_image_digest)
      WHEN layered.turn_id IS NOT NULL THEN json_object(
        'kind', 'Layered', 'baseImageDigest', layered.base_image_digest, 'harnessLayerDigest', layered.harness_layer_digest
      )
    END,
    'offeredBoot', CASE json_extract(offer.choice, '$.kind')
      WHEN 'Layer' THEN json_object('kind', 'Layer', 'layer', json_object(
        'prebuildId', json_extract(offer.choice, '$.layer.prebuildId'),
        'layerDigest', json_extract(offer.choice, '$.layer.layerDigest'),
        'keyInputDigest', json_extract(offer.choice, '$.layer.keyInputDigest')
      ))
      ELSE json(offer.choice)
    END,
    'failure', CASE WHEN failure.turn_id IS NOT NULL THEN json_object(
      'reason', failure.reason, 'detail', failure.detail, 'failedAt', failure.failed_at, 'createdAt', failure.created_at,
      'offered', json(CASE t.offer_sent WHEN 1 THEN 'true' ELSE 'false' END)
    ) END,
    'foldedInto', fold.head_turn_id,
    'foldedTurnIds', json((
      SELECT json_group_array(f.turn_id ORDER BY v.created_at, v.rowid)
      FROM turn_folds f JOIN turns v ON v.turn_id = f.turn_id WHERE f.head_turn_id = t.turn_id
    )),
    'cancelRequested', json(CASE WHEN cancel.turn_id IS NOT NULL THEN 'true' ELSE 'false' END),
    'trigger', CASE WHEN origin.turn_id IS NOT NULL THEN
      json_object('triggerId', origin.trigger_id, 'deliveryId', origin.delivery_id)
    END,
    'subscription', CASE WHEN delivery.turn_id IS NOT NULL THEN json_object(
      'subscriptionId', delivery.subscription_id,
      'composed', json(CASE delivery.composed WHEN 1 THEN 'true' ELSE 'false' END),
      'lastEventId', delivery.last_event_id
    ) END,
    'idleWakeSubscriptionId', idle.subscription_id,
    'handovers', json((
      SELECT json_group_array(json_patch('{}', json_object(
        'credentialHandoverId', h.credential_handover_id, 'hostId', h.host_id, 'variableNames', json(h.variable_names),
        'createdAt', h.created_at, 'repositoryCredentialSource', h.repository_credential_source,
        'holder', CASE WHEN o.credential_handover_id IS NOT NULL THEN json_object(
          'secretSetId', o.secret_set_id, 'memberName', o.member_name,
          'memberUpdatedAt', o.member_updated_at, 'memberRevision', o.member_revision
        ) END
      )) ORDER BY h.created_at, h.rowid)
      FROM credential_handovers h
      LEFT JOIN credential_handover_holders o ON o.credential_handover_id = h.credential_handover_id
      WHERE h.turn_id = t.turn_id
    )),
    'snapshotRequests', json(coalesce(request.requests, '[]')),
    'result', CASE
      WHEN t.state != 'Running' THEN NULL
      WHEN t.stopped_at_tool_call = 1 THEN 'StoppedAtToolCall'
      WHEN t.result_printed = 1 THEN 'Success'
    END
  ))
FROM turns t
JOIN sessions s ON s.session_id = t.session_id
JOIN placed ON placed.turn_id = t.turn_id
LEFT JOIN ordered handed ON handed.session_id = placed.session_id AND handed.place = placed.handover_place
LEFT JOIN turn_models own ON own.turn_id = t.turn_id
LEFT JOIN turn_goals goal ON goal.turn_id = t.turn_id
LEFT JOIN turn_callers caller ON caller.turn_id = t.turn_id
LEFT JOIN turn_warnings warning ON warning.turn_id = t.turn_id
LEFT JOIN turn_full_images whole ON whole.turn_id = t.turn_id
LEFT JOIN turn_layered_images layered ON layered.turn_id = t.turn_id
LEFT JOIN session_prebuild_offers offer ON offer.turn_id = t.turn_id
LEFT JOIN turn_failures failure ON failure.turn_id = t.turn_id
LEFT JOIN turn_folds fold ON fold.turn_id = t.turn_id
LEFT JOIN turn_cancels cancel ON cancel.turn_id = t.turn_id AND s.state != 'Archived'
LEFT JOIN turn_trigger_origins origin ON origin.turn_id = t.turn_id
LEFT JOIN subscription_turns delivery ON delivery.turn_id = t.turn_id
LEFT JOIN subscription_idle_wake_turns idle ON idle.turn_id = t.turn_id
LEFT JOIN (
  SELECT turn_id, max(created_at) AS created_at, json_group_array(json_object(
    'snapshotId', snapshot_id, 'boxId', box_id, 'snapshotSeq', snapshot_seq, 'storageKey', storage_key, 'createdAt', created_at
  ) ORDER BY snapshot_seq) AS requests
  FROM snapshot_requests GROUP BY turn_id
) request ON request.turn_id = t.turn_id;

INSERT INTO turn_steers
SELECT turn_id, steer_id, prompt, delivered, created_at FROM steers;

INSERT INTO event_pages
SELECT min(event_id), max(event_id), max(created_at), json_group_array(json(entry) ORDER BY event_id)
FROM (
  SELECT
    e.event_id,
    e.created_at,
    (row_number() OVER (ORDER BY e.event_id) - 1) / 100 AS hundred,
    sum(octet_length(e.payload)) OVER (ORDER BY e.event_id) / 262144 AS quarter_mib,
    json_patch(
      json_object('eventId', e.event_id, 'createdAt', e.created_at, 'payload', json(e.payload)),
      json_object('sessionId', held.session_id, 'tags', json(held.tags))
    ) AS entry
  FROM events e LEFT JOIN event_sessions held ON held.event_id = e.event_id
)
GROUP BY hundred, quarter_mib;

INSERT INTO event_pages
SELECT seq, seq, 0, '[]' FROM sqlite_sequence
WHERE name = 'events' AND seq > 0 AND NOT EXISTS (SELECT 1 FROM events);

INSERT INTO subscription_records
SELECT
  u.subscription_id,
  u.session_id,
  u.crew_id,
  CASE
    WHEN ended.subscription_id IS NOT NULL THEN 'Ended'
    WHEN active.subscription_id IS NOT NULL THEN 'Active'
    ELSE 'Paused'
  END,
  u.cursor_event_id,
  u.expires_at,
  u.created_at,
  u.updated_at,
  u.prompt,
  u.goal,
  json_patch('{}', json_object(
    'events', json((
      SELECT json_group_array(event ORDER BY event) FROM subscription_events WHERE subscription_id = u.subscription_id
    )),
    'crewTags', json((
      SELECT json_group_array(tag ORDER BY tag) FROM subscription_crew_tags WHERE subscription_id = u.subscription_id
    )),
    'spineItem', u.spine_item,
    'pause', CASE
      WHEN requested.subscription_id IS NOT NULL THEN json_object(
        'reason', json_object('kind', 'ByRequest', 'message', requested.message), 'pausedAt', requested.paused_at
      )
      WHEN undelivered.subscription_id IS NOT NULL THEN json_object(
        'reason', json_object('kind', 'DeliveryFailed', 'turnId', undelivered.turn_id), 'pausedAt', undelivered.paused_at
      )
      WHEN credit.subscription_id IS NOT NULL THEN json_object(
        'reason', json_object('kind', 'CreditExhausted', 'turnId', credit.turn_id), 'pausedAt', credit.paused_at
      )
      WHEN failing.subscription_id IS NOT NULL THEN
        json_object('reason', json_object('kind', 'CrewFailing'), 'pausedAt', failing.paused_at)
      WHEN refused.subscription_id IS NOT NULL THEN
        json_object('reason', json_object('kind', 'StartsRefused'), 'pausedAt', refused.paused_at)
    END,
    'end', CASE WHEN ended.subscription_id IS NOT NULL THEN
      json_object('reason', ended.reason, 'endedAt', ended.ended_at)
    END,
    'roomSignalEventId', (
      SELECT signal_event_id FROM subscription_room_signals WHERE subscription_id = u.subscription_id
    ),
    'idleSignalEventId', (
      SELECT signal_event_id FROM subscription_idle_signals WHERE subscription_id = u.subscription_id
    ),
    'failedDeliveryTurnId', (
      SELECT d.turn_id FROM subscription_turns d
      LEFT JOIN turn_folds fold ON fold.turn_id = d.turn_id
      JOIN turns carrier ON carrier.turn_id = coalesce(fold.head_turn_id, d.turn_id)
      WHERE d.subscription_id = u.subscription_id AND d.composed = 1 AND carrier.state = 'Failed'
    ),
    'crewFailuresInARow', u.crew_failures_in_a_row,
    'deliveryFailuresInARow', u.delivery_failures_in_a_row,
    'startRefusalsInARow', u.start_refusals_in_a_row,
    'sessionFailure', json((
      SELECT json_object('reason', reason, 'failureCount', failure_count, 'updatedAt', updated_at)
      FROM subscription_session_failures WHERE subscription_id = u.subscription_id
    )),
    'roomWait', json((
      SELECT json_object(
        'sized', json(CASE w.sized WHEN 0 THEN 'false' ELSE 'true' END),
        'hostIds', json((
          SELECT json_group_array(host_id ORDER BY host_id) FROM subscription_room_wait_hosts
          WHERE subscription_id = w.subscription_id
        )),
        'sizes', json((
          SELECT json_group_array(json_object(
            'architecture', architecture, 'boxMemoryMib', box_memory_mib, 'boxDiskMib', box_disk_mib
          ) ORDER BY architecture, box_memory_mib, box_disk_mib) FROM subscription_room_wait_sizes
          WHERE subscription_id = w.subscription_id
        ))
      )
      FROM subscription_room_waits w WHERE w.subscription_id = u.subscription_id
    ))
  ))
FROM subscriptions u
LEFT JOIN subscription_ends ended ON ended.subscription_id = u.subscription_id
LEFT JOIN subscription_actives active ON active.subscription_id = u.subscription_id
LEFT JOIN subscription_requested_pauses requested ON requested.subscription_id = u.subscription_id
LEFT JOIN subscription_delivery_failed_pauses undelivered ON undelivered.subscription_id = u.subscription_id
LEFT JOIN subscription_credit_exhausted_pauses credit ON credit.subscription_id = u.subscription_id
LEFT JOIN subscription_crew_failing_pauses failing ON failing.subscription_id = u.subscription_id
LEFT JOIN subscription_starts_refused_pauses refused ON refused.subscription_id = u.subscription_id;

INSERT INTO subscription_record_tags
SELECT tag, subscription_id FROM subscription_crew_tags;

INSERT INTO wake_triggers
SELECT
  g.trigger_id,
  target.session_id,
  g.name,
  g.name,
  g.source,
  coalesce(github.event, connector.event),
  g.created_at,
  g.updated_at,
  json_patch('{}', json_object(
    'connectorId', connector.connector_id,
    'repository', (SELECT repository FROM trigger_start_repositories WHERE trigger_id = g.trigger_id),
    'conditions', json((
      SELECT json_group_array(json_object('position', position, 'field', field, 'value', value) ORDER BY position, value)
      FROM trigger_conditions WHERE trigger_id = g.trigger_id
    )),
    'prompt', g.prompt,
    'principalId', g.principal_id,
    'personaId', g.persona_id,
    'model', CASE g.model_named WHEN 1 THEN g.model END,
    'armedBySessionId', (SELECT session_id FROM trigger_armers WHERE trigger_id = g.trigger_id)
  ))
FROM trigger_session_targets target
JOIN triggers g ON g.trigger_id = target.trigger_id
LEFT JOIN trigger_github_events github ON github.trigger_id = g.trigger_id
LEFT JOIN trigger_connector_events connector ON connector.trigger_id = g.trigger_id
WHERE g.source != 'Schedule';

INSERT INTO wake_schedules
SELECT
  g.trigger_id,
  coalesce(target.session_id, handover.session_id),
  g.name,
  CASE WHEN pause.trigger_id IS NULL THEN 'Armed' ELSE 'Paused' END,
  CASE
    WHEN pause.trigger_id IS NULL THEN (SELECT due_at FROM trigger_schedule_dues WHERE trigger_id = g.trigger_id)
    ELSE coalesce(last.due_at, strftime('%Y-%m-%dT%H:%M:%fZ', pause.paused_at / 1000.0, 'unixepoch'))
  END,
  g.created_at,
  g.updated_at,
  json_patch('{}', json_object(
    'wakes', CASE WHEN target.session_id IS NOT NULL THEN 'Session' ELSE 'Handover' END,
    'when', json(coalesce(
      (SELECT json_object('kind', 'At', 'at', at) FROM trigger_at_schedules WHERE trigger_id = g.trigger_id),
      (SELECT json_object('kind', 'Cron', 'expression', expression, 'timeZone', time_zone)
        FROM trigger_cron_schedules WHERE trigger_id = g.trigger_id)
    )),
    'pausedAt', pause.paused_at,
    'lastRun', CASE WHEN last.trigger_id IS NOT NULL THEN json_object('dueAt', last.due_at, 'firedAt', last.fired_at) END,
    'failure', json((
      SELECT json_object('reason', reason, 'failureCount', failure_count, 'updatedAt', updated_at)
      FROM trigger_schedule_failures WHERE trigger_id = g.trigger_id
    )),
    'repository', (SELECT repository FROM trigger_start_repositories WHERE trigger_id = g.trigger_id),
    'prompt', g.prompt,
    'principalId', g.principal_id,
    'personaId', g.persona_id,
    'model', CASE g.model_named WHEN 1 THEN g.model END,
    'armedBySessionId', (SELECT session_id FROM trigger_armers WHERE trigger_id = g.trigger_id)
  ))
FROM triggers g
LEFT JOIN trigger_session_targets target ON target.trigger_id = g.trigger_id
LEFT JOIN trigger_handovers handover ON handover.trigger_id = g.trigger_id
LEFT JOIN trigger_schedule_pauses pause ON pause.trigger_id = g.trigger_id
LEFT JOIN trigger_schedule_last_runs last ON last.trigger_id = g.trigger_id
WHERE g.source = 'Schedule' AND (target.trigger_id IS NOT NULL OR handover.trigger_id IS NOT NULL);

INSERT INTO trigger_names
SELECT trigger_id, name FROM triggers
WHERE trigger_id NOT IN (SELECT trigger_id FROM trigger_session_targets UNION SELECT trigger_id FROM trigger_handovers);

INSERT INTO trigger_firings
SELECT trigger_id, delivery_id FROM session_trigger_origins
UNION
SELECT trigger_id, delivery_id FROM turn_trigger_origins
UNION
SELECT trigger_id, delivery_id FROM queued_start_deliveries;

INSERT INTO box_discards
SELECT session_id, host_id, box_id FROM pending_discards;

INSERT INTO prebuild_records
SELECT
  p.prebuild_id,
  p.prebuild_configuration_id,
  p.session_id,
  p.branch,
  p.head_sha,
  p.input_digest,
  p.guest_image_digest,
  p.state,
  p.started_by,
  p.started_at,
  p.created_at,
  p.updated_at,
  json_patch('{}', json_object(
    'layer', json((
      SELECT json_object(
        'storageKey', storage_key, 'layerDigest', layer_digest, 'layerSizeBytes', layer_size_bytes, 'finishedAt', finished_at
      ) FROM configuration_prebuild_layers WHERE prebuild_id = p.prebuild_id
    )),
    'failure', json((
      SELECT json_object('phase', phase, 'detail', detail, 'fix', fix, 'finishedAt', finished_at)
      FROM configuration_prebuild_failures WHERE prebuild_id = p.prebuild_id
    ))
  ))
FROM configuration_prebuilds p;

CREATE INDEX session_records_open ON session_records (host_id, session_id) WHERE is_open = 1;
CREATE INDEX session_records_closed ON session_records (updated_at, session_id) WHERE is_open = 0;
CREATE INDEX subscription_records_open ON subscription_records (session_id) WHERE state != 'Ended';
