import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const MIGRATIONS = new URL("../migrations/tenant/", import.meta.url);
const migration = (name: string): string => readFileSync(new URL(name, MIGRATIONS), "utf8");

test("box disk keeps stored personas at their size, leaves the sessions table as it is, holds new sizes between 1024 and 262144 MiB, and goes with its session", () => {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
  for (const name of readdirSync(MIGRATIONS).sort()) {
    if (name >= "0123") break;
    db.exec(migration(name));
  }
  db.exec(
    "INSERT INTO secret_sets (secret_set_id, name, created_at, updated_at) VALUES ('sst', 'default', 1000, 1000)",
  );
  const persona = db.prepare(
    `INSERT INTO personas (persona_id, tenant_id, name, harness, box_disk_mib, created_at, updated_at)
    VALUES (?, 'tnt', ?, 'ClaudeCode', ?, 1000, 1000)`,
  );
  persona.run("prs_stored", "stored", 65536);
  const session = db.prepare(
    `INSERT INTO sessions (session_id, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model, state, last_line_seq, endpoint, created_at, updated_at)
    VALUES (?, 'prn', 'hst', 'box', 'prs_stored', 'https://github.com/acme/app', 'ClaudeCode', '2.1.4', 'model', 'Archived', 1, '', 1000, 1000)`,
  );
  session.run("ses_stored");
  const sessionsTable = (): unknown => db.prepare("SELECT sql FROM sqlite_master WHERE name = 'sessions'").get()?.sql;
  const before = sessionsTable();

  db.exec(migration("0123_box_disk_min_1024.sql"));

  assert.equal(sessionsTable(), before);
  persona.run("prs_small", "small", 1024);
  persona.run("prs_large", "large", 262144);
  for (const [id, size] of [
    ["prs_tiny", 1023],
    ["prs_huge", 262145],
  ] as const) {
    assert.throws(() => persona.run(id, id, size), /CHECK constraint failed: box_disk_mib BETWEEN 1024 AND 262144/);
  }
  assert.deepEqual(
    db
      .prepare("SELECT persona_id, box_disk_mib FROM personas ORDER BY persona_id")
      .all()
      .map((row) => ({ ...row })),
    [
      { persona_id: "prs_large", box_disk_mib: 262144 },
      { persona_id: "prs_small", box_disk_mib: 1024 },
      { persona_id: "prs_stored", box_disk_mib: 65536 },
    ],
  );
  session.run("ses_small");
  session.run("ses_tiny");
  const sized = db.prepare("INSERT INTO session_box_disk (session_id, box_disk_mib) VALUES (?, ?)");
  sized.run("ses_small", 1024);
  assert.throws(() => sized.run("ses_tiny", 1023), /CHECK constraint failed: box_disk_mib BETWEEN 1024 AND 262144/);

  db.exec("DELETE FROM sessions WHERE session_id = 'ses_small'");
  assert.equal(db.prepare("SELECT count(*) AS n FROM session_box_disk").get()?.n, 0);
});
