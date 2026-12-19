import assert from "node:assert/strict";
import { register } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const LAST_LEGACY_MIGRATION = "0147_host_drains";
const LEGACY_ROWS_CHANGED_BUDGET = 5_000;

register("./scenarios/harness/hooks.mjs", import.meta.url);

test("tenant migrations stay within their row change budget on a tenant with history", async (t) => {
  const { TENANT_MIGRATIONS }: { TENANT_MIGRATIONS: readonly { name: string; sql: string }[] } = await import(
    new URL("../src/tenant-migrations.ts", import.meta.url).href
  );
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const totalChanges = db.prepare("SELECT total_changes() AS rows_changed");
  const rowsChanged = (): number => Number(totalChanges.get()?.rows_changed);

  for (const { name, sql } of TENANT_MIGRATIONS) {
    const before = rowsChanged();
    db.exec(sql);
    const changed = rowsChanged() - before;
    const budget = name <= LAST_LEGACY_MIGRATION ? LEGACY_ROWS_CHANGED_BUDGET : 0;
    assert.ok(changed <= budget, `${name} changed ${changed} rows (budget ${budget})`);

    if (name === "0001_tenant") {
      db.exec(`INSERT INTO personas (persona_id, tenant_id, name, instructions, settings, mcp_servers, created_at, updated_at)
        VALUES ('persona', 'tenant', 'Builder', 'Build the change', '{}', '{}', 1, 1)`);
    }
    if (name === "0004_sessions") {
      db.exec(`WITH RECURSIVE history(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM history WHERE n < 1000)
        INSERT INTO sessions (session_id, principal_id, host_id, box_id, secret_set_id, persona_id, repository, harness, harness_version, model, state, last_line_seq, endpoint, created_at, updated_at)
        SELECT 'session-' || n, 'principal', 'host', 'box-' || n, 'secret-set', 'persona', 'https://example.test/team/app',
          'ClaudeCode', '2.1.4', 'model', CASE WHEN n = 1 THEN 'Failed' WHEN n <= 100 THEN 'Idle' ELSE 'Archived' END, 10, '', n, n
        FROM history;

        WITH RECURSIVE history(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM history WHERE n < 5)
        INSERT INTO turns (turn_id, session_id, box_id, prompt, state, line_count, created_at, updated_at)
        SELECT session_id || '-turn-' || n, session_id, box_id, 'Build the change',
          CASE WHEN session_id = 'session-1' AND n = 1 THEN 'Failed' ELSE 'Completed' END, 2, created_at, updated_at
        FROM sessions CROSS JOIN history;

        INSERT INTO turn_failures (turn_id, session_id, reason, detail, failed_at, created_at)
        VALUES ('session-1-turn-1', 'session-1', 'HostUnavailable', 'host disconnected', '2026-01-01T00:00:00Z', 1);`);
    }
    if (name === "0069_events") {
      db.exec(`INSERT INTO events (payload, created_at)
        SELECT json_object('event', 'TurnCompleted', 'turnId', turn_id, 'sessionId', session_id), updated_at FROM turns;

        INSERT INTO event_sessions (event_id, session_id)
        SELECT event_id, json_extract(payload, '$.sessionId') FROM events;`);
    }
  }
});
