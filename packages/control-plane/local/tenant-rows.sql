INSERT INTO connector_names VALUES ('c1', 'recall', 1, 1), ('c2', 'linear', 1, 1);
INSERT INTO recall_webhooks VALUES ('c1', 'https://recall.example', 'account', 'hook', 'secret', 3);
INSERT INTO prebuild_configurations VALUES
  ('pc1', 'https://github.com/o/r', 'main', 1, 1, 'Active', 0, 'owner', '2026-12-01T00:00:00.000Z', 1, 1);

INSERT INTO sessions (session_id, name, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model, model_source, state, last_line_seq, endpoint, created_at, updated_at) VALUES
  ('running', 'brave otter', 'p1', 'h1', 'b1', 'agent', 'https://github.com/o/r', 'ClaudeCode', '2.0', 'opus', 'Call', 'Running', 12, 'https://api.example', 100, 190),
  ('idle', 'calm heron', 'p1', 'h1', 'b2', 'agent', 'https://github.com/o/r', 'Codex', '1.0', 'sonnet', 'Persona', 'Idle', 40, 'https://api.example', 200, 290),
  ('suspended', 'wry fox', 'p2', 'h2', 'b3', 'agent', 'https://github.com/o/r', 'ClaudeCode', '2.0', 'haiku', 'Harness', 'Suspended', 4, 'https://api.example', 300, 390),
  ('stopping', NULL, 'p2', 'h2', 'b4', 'agent', 'https://github.com/o/r', 'ClaudeCode', '2.0', 'haiku', 'Call', 'Stopping', 0, 'https://api.example', 400, 490),
  ('failed', 'odd "wren"', 'p2', 'h2', 'b5', 'agent', 'https://github.com/o/r', 'ClaudeCode', '2.0', 'haiku', 'Call', 'Failed', 0, 'https://api.example', 500, 590),
  ('archived', 'brave otter', 'p1', 'h1', 'b6', 'agent', 'https://github.com/o/r', 'ClaudeCode', '2.0', 'haiku', 'Call', 'Archived', 9, 'https://api.example', 50, 90),
  ('archived with a turn', 'shy finch', 'p1', 'h1', 'b8', 'agent', 'https://github.com/o/r', 'ClaudeCode', '2.0', 'haiku', 'Call', 'Archived', 0, 'https://api.example', 70, 96),
  ('build', 'keen lynx', 'p1', 'h1', 'b7', 'pc1', 'https://github.com/o/r', 'ClaudeCode', '2.0', 'haiku', 'Call', 'Stopped', 9, 'https://api.example', 60, 95);
INSERT INTO session_box_memory VALUES ('running', 2048), ('idle', 8192);
INSERT INTO session_box_disk VALUES ('running', 131072), ('idle', 2048);
INSERT INTO session_box_retention VALUES ('running', 'Warm'), ('idle', 'Off');
INSERT INTO suspended_disks VALUES ('suspended', 'b3', 5368709121, 385, 386);
INSERT INTO session_issues VALUES ('running', 7, 'It''s "broken"', 'https://github.com/o/r/issues/7', 'fix/7');
INSERT INTO session_origins VALUES ('idle', 'running', 'r1');
INSERT INTO session_trigger_origins VALUES ('suspended', 'cron', '2026-12-22T08:00:00.000Z');
INSERT INTO session_spine_items VALUES ('running', 'spine-1');
INSERT INTO session_failures VALUES ('failed', 'HostRevoked', 'the host was revoked');
INSERT INTO box_suspends VALUES ('stopping', 'b4');
INSERT INTO person_stops VALUES ('stopping');
INSERT INTO session_prebuild_opt_outs VALUES ('idle');
INSERT INTO session_prebuild_absences VALUES ('idle', 'NoPrebuildRequested', 'the start asked for none', 201);
INSERT INTO session_prebuild_boots VALUES ('running', 'pb1', 'sha256:layer', 'sha256:key');
INSERT INTO session_prebuild_checkouts VALUES ('running', 'sha256:checkout');
INSERT INTO session_prebuild_offers VALUES
  ('suspended', 's1', '{"kind":"Layer","layer":{"prebuildId":"pb1","layerDigest":"sha256:layer","keyInputDigest":"sha256:key","storageKey":"layer","base":{"architecture":"Amd64","imageDigest":"sha256:image","kernelDigest":"sha256:kernel","manifestDigest":"sha256:manifest"}}}'),
  ('running', 'r2', '{"kind":"Plain","reason":"NoPrebuildRequested","detail":"the start asked for none"}');
INSERT INTO session_lifecycle_dues VALUES ('idle', 'Suspend', 300290);
INSERT INTO session_connectors VALUES ('running', 'c2'), ('running', 'c1');
INSERT INTO session_tags VALUES ('running', 'pr-123'), ('running', 'crew:a'), ('archived', 'crew:a');
INSERT INTO recall_wakes VALUES ('c1', 1, 'running', NULL), ('c1', 2, 'running', '{"code":"SessionArchived","detail":"gone"}');
INSERT INTO rate_limit_wakes VALUES
  ('idle', '2026-12-22T09:00:00.000Z', 'start', '2026-12-22T08:59:30.000Z', 0),
  ('idle', '2026-12-22T09:01:00.000Z', 'send', '2026-12-22T09:00:30.000Z', 2);
INSERT INTO rate_limit_wake_retries VALUES ('idle', '2026-12-22T09:01:00.000Z', '2026-12-22T09:03:00.000Z');

INSERT INTO turns (turn_id, session_id, host_id, box_id, prompt, state, line_count, offer_sent, unheld_heartbeats, result_printed, stopped_at_tool_call, created_at, updated_at) VALUES
  ('r1', 'running', 'h1', 'b1', 'First', 'Completed', 12, 1, 0, 1, 0, 100, 150),
  ('r3', 'running', 'h1', 'b1', 'Third', 'Running', 0, 1, 0, 1, 0, 160, 170),
  ('r2', 'running', 'h1', 'b1', 'Second', 'Offered', 0, 0, 0, 0, 0, 160, 160),
  ('i1', 'idle', 'h1', 'b2', 'Head', 'Failed', 40, 1, 0, 0, 1, 200, 280),
  ('i2', 'idle', 'h1', 'b2', 'Folded one', 'Failed', 0, 0, 0, 0, 0, 210, 230),
  ('i3', 'idle', 'h1', 'b2', 'Folded two', 'Failed', 0, 0, 0, 0, 0, 220, 230),
  ('s1', 'suspended', 'h2', 'b3', 'Only', 'Offered', 4, 1, 1, 0, 0, 300, 390),
  ('t1', 'stopping', 'h2', 'b4', 'Only', 'Failed', 0, 1, 0, 0, 0, 400, 480),
  ('f1', 'failed', 'h2', 'b5', 'Only', 'Failed', 0, 1, 0, 0, 0, 500, 580),
  ('a1', 'archived', 'h1', 'b6', 'Only', 'Completed', 9, 1, 0, 1, 0, 50, 80),
  ('w1', 'archived with a turn', 'h1', 'b8', 'Only', 'Offered', 0, 0, 0, 0, 0, 70, 96),
  ('b1', 'build', 'h1', 'b7', 'Set up', 'Completed', 9, 1, 0, 1, 0, 60, 94);
INSERT INTO turn_failures VALUES
  ('i1', 'idle', 'PlanLimitReached', 'the plan limit', '2026-12-22T08:00:00.000Z', 280),
  ('i2', 'idle', 'Cancelled', 'folded', '2026-12-22T07:00:00.000Z', 230),
  ('i3', 'idle', 'Cancelled', 'folded', '2026-12-22T07:00:00.000Z', 230),
  ('t1', 'stopping', 'Evicted', 'short of memory', '2026-12-22T08:00:00.000Z', 480),
  ('f1', 'failed', 'HostRevoked', 'the host was revoked', '2026-12-22T08:00:00.000Z', 580);
INSERT INTO turn_folds VALUES ('i3', 'i1'), ('i2', 'i1');
INSERT INTO turn_cancels VALUES ('t1'), ('a1');
INSERT INTO turn_callers VALUES ('r3', '{"kind":"Turn","sessionId":"idle","turnId":"i1"}'), ('i1', '{"kind":"Person","principalId":"p2"}');
INSERT INTO turn_goals VALUES ('r3', 'All tests pass', 160);
INSERT INTO turn_warnings VALUES ('r1', 'the connector linear is not connected', 100);
INSERT INTO turn_models (turn_id, model, model_source) VALUES ('r1', 'haiku', 'Persona');
INSERT INTO turn_full_images VALUES ('r1', 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 101);
INSERT INTO turn_layered_images VALUES ('i1', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 201);
INSERT INTO turn_resends (turn_id, session_id, resend_at, attempts) VALUES ('i1', 'idle', '2026-12-22T12:00:00.000Z', 1);
INSERT INTO turn_trigger_origins VALUES ('s1', 'cron', '2026-12-22T09:00:00.000Z');
INSERT INTO credential_handovers (credential_handover_id, turn_id, host_id, variable_names, created_at, repository_credential_source) VALUES
  ('o1', 'r1', 'h1', '["A","B"]', 101, 'GitHubApp'),
  ('o2', 'r1', 'h2', '[]', 102, 'None'),
  ('o3', 'i1', 'h1', '["C"]', 201, 'None');
INSERT INTO credential_handover_holders VALUES ('o1', 'set1', 'TOKEN', 90, 4);
INSERT INTO snapshot_requests VALUES ('n3', 'running', 'b1', 'r3', 3, 't/running/work/3', 175), ('n9', 'stopping', 'b4', 't1', 1, 't/stopping/work/1', 485);
INSERT INTO snapshots VALUES ('n1', 'running', 'b1', 'r1', 1, 't/running/work/1', 1024, 150, 150), ('n8', 'suspended', 'b3', 's0', 1, 't/suspended/work/1', 7, 301, 302);
INSERT INTO snapshot_failures VALUES
  ('n2', 'running', 'r1', 2, 'UploadRejected', 'the sizes differ', '2026-12-22T08:00:00.000Z', 151, 'b1', 't/running/work/2');
INSERT INTO stop_failures VALUES
  ('sf2', 'idle', 'BoxNotStopped', 'busy again', '2026-12-22T08:02:00.000Z', 282),
  ('sf1', 'idle', 'BoxNotStopped', 'busy', '2026-12-22T08:01:00.000Z', 281);
INSERT INTO steers VALUES ('st1', 'r3', 'Look at the log', 171, 1), ('st2', 'r3', 'Stop there', 172, 0);

INSERT INTO queued_starts VALUES ('queued', 'q1', '{"tags":["crew:a"]}', 2048, 600, NULL, NULL, NULL, 600);
INSERT INTO queued_start_deliveries VALUES ('queued', 'hook', 'delivery-9');
WITH RECURSIVE n(i) AS (SELECT 5 UNION ALL SELECT i + 1 FROM n WHERE i < 254)
  INSERT INTO events (event_id, payload, created_at) SELECT i, json_object('event', 'HostOnline', 'hostId', 'h' || i, 'note', NULL), 1000 + i FROM n;
UPDATE events SET payload = '{"event":"TurnStarted","turnId":"r3","sessionId":"running"}' WHERE event_id = 6;
INSERT INTO event_sessions VALUES (6, 'running', '["crew:a","pr-123"]'), (7, 'idle', '[]');

INSERT INTO personas (persona_id, tenant_id, name, harness, created_at, updated_at) VALUES ('agent', 'tenant', 'agent', 'ClaudeCode', 1, 1);
INSERT INTO crews (crew_id, tenant_id, name, foreman_persona_id, created_at, updated_at) VALUES ('crew', 'tenant', 'crew', 'agent', 1, 1);
INSERT INTO subscriptions VALUES
  ('active', 'running', 'Watch', 'Done', '2026-12-29T00:00:00.000Z', 6, 110, 111, 1, 2, 3, 'crew', 'https://github.com/o/r/issues/7'),
  ('requested', 'idle', 'Watch', 'Done', '2026-12-29T00:00:00.000Z', 6, 112, 112, 0, 0, 0, NULL, NULL),
  ('undelivered', 'idle', 'Watch', 'Done', '2026-12-29T00:00:00.000Z', 6, 113, 113, 0, 0, 0, NULL, NULL),
  ('credit', 'idle', 'Watch', 'Done', '2026-12-29T00:00:00.000Z', 6, 114, 114, 0, 0, 0, NULL, NULL),
  ('failing', 'idle', 'Watch', 'Done', '2026-12-29T00:00:00.000Z', 6, 115, 115, 0, 0, 0, NULL, NULL),
  ('refused', 'idle', 'Watch', 'Done', '2026-12-29T00:00:00.000Z', 6, 116, 116, 0, 0, 0, NULL, NULL),
  ('ended', 'archived', 'Watch', 'Done', '2026-12-29T00:00:00.000Z', 6, 117, 117, 0, 0, 0, NULL, NULL);
INSERT INTO subscription_events VALUES ('active', 'TurnFailed'), ('active', 'SessionIdle'), ('ended', 'SessionIdle');
INSERT INTO subscription_crew_tags VALUES ('active', 'pr-123'), ('active', 'crew:a');
INSERT INTO subscription_actives VALUES ('active');
INSERT INTO subscription_requested_pauses VALUES ('requested', 'on hold', '2026-12-22T08:00:00.000Z');
INSERT INTO subscription_delivery_failed_pauses VALUES ('undelivered', 'i1', '2026-12-22T08:01:00.000Z');
INSERT INTO subscription_credit_exhausted_pauses VALUES ('credit', 'i1', '2026-12-22T08:02:00.000Z');
INSERT INTO subscription_crew_failing_pauses VALUES ('failing', '2026-12-22T08:03:00.000Z');
INSERT INTO subscription_starts_refused_pauses VALUES ('refused', '2026-12-22T08:04:00.000Z');
INSERT INTO subscription_ends VALUES ('ended', 'GoalMet', '2026-12-22T08:05:00.000Z');
INSERT INTO subscription_idle_signals VALUES ('active', 8);
INSERT INTO subscription_session_failures VALUES ('active', 'HostDropped', 2, 119);
INSERT INTO subscription_room_waits VALUES ('active', 1);
INSERT INTO subscription_room_signals VALUES ('active', 9);
INSERT INTO subscription_room_wait_hosts VALUES ('active', 'h2'), ('active', 'h1');
INSERT INTO subscription_room_wait_sizes VALUES ('active', 'Amd64', 2048, 1024), ('active', 'Arm64', 4096, 2048);
INSERT INTO subscription_turns VALUES ('r3', 'active', 1, 6), ('i2', 'undelivered', 1, 4);
INSERT INTO subscription_idle_wake_turns VALUES ('r1', 'active');

INSERT INTO triggers (trigger_id, name, source, persona_id, model, prompt, principal_id, created_at, updated_at, model_named) VALUES
  ('tenant', 'nightly', 'GitHub', 'agent', 'opus', 'Start', 'p1', 1, 1, 1),
  ('hook', 'checks', 'GitHub', 'agent', 'opus', 'Checks ran', 'p1', 121, 122, 1),
  ('linear', 'issue moved', 'Connector', 'agent', 'unnamed', 'Look', 'p1', 123, 123, 0),
  ('cron', 'hourly', 'Schedule', 'agent', 'opus', 'Again', 'p1', 124, 124, 1),
  ('at', 'once', 'Schedule', 'agent', 'opus', 'Take over', 'p1', 125, 125, 1);
INSERT INTO trigger_github_events VALUES ('tenant', 'push'), ('hook', 'check_suite');
INSERT INTO trigger_connector_events VALUES ('linear', 'c2', 'issue.updated');
INSERT INTO trigger_start_repositories VALUES ('linear', 'https://github.com/o/r'), ('at', 'https://github.com/o/r');
INSERT INTO trigger_conditions VALUES ('hook', 1, 'conclusion', 'success'), ('hook', 0, 'branch', 'main'), ('hook', 1, 'conclusion', 'failure');
INSERT INTO cancelled_start_deliveries VALUES ('cancelled', 'tenant', 'delivery-8');
INSERT INTO trigger_session_targets VALUES ('hook', 'running'), ('linear', 'running'), ('cron', 'suspended');
INSERT INTO trigger_handovers VALUES ('at', 'idle');
INSERT INTO trigger_armers VALUES ('hook', 'idle');
INSERT INTO trigger_cron_schedules VALUES ('cron', '0 * * * *', 'Europe/Amsterdam');
INSERT INTO trigger_at_schedules VALUES ('at', '2026-12-23T08:00:00.000Z');
INSERT INTO trigger_schedule_dues VALUES ('at', '2026-12-23T08:00:00.000Z');
INSERT INTO trigger_schedule_pauses VALUES ('cron', 1766390400123);
INSERT INTO trigger_schedule_last_runs VALUES ('cron', '2026-12-22T09:00:00.000Z', 1766394000456);
INSERT INTO trigger_schedule_failures VALUES ('cron', 'HostDropped', 3, 126);

INSERT INTO pending_discards VALUES ('archived', 'h1', 'b6'), ('archived', 'h2', 'b0');
INSERT INTO configuration_prebuilds VALUES
  ('pb1', 'pc1', 'build', 'main', 'abc', 'sha256:in', 'sha256:guest', 'Done', 'BaseImageChange', '2026-12-22T07:00:00.000Z', 61, 95),
  ('pb2', 'pc1', 'archived', 'main', 'def', 'sha256:in2', 'sha256:guest', 'Failed', 'BaseImageChange', '2026-12-22T06:00:00.000Z', 51, 89);
INSERT INTO configuration_prebuild_layers VALUES ('pb1', 't/build/layer/1', 'sha256:layer', 4096, '2026-12-22T07:30:00.000Z');
INSERT INTO configuration_prebuild_failures VALUES ('pb2', 'Build', 'exit 1', 'Fix the script', '2026-12-22T06:30:00.000Z');
