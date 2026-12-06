import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { SessionBaseSchema } from "@tumpel/schemas";
import { migratedDatabase } from "./scenarios/harness/runtime.ts";

const MIGRATIONS = new URL("../migrations/tenant/", import.meta.url);

const seeded = (live: number, archived: number) => {
  const db = migratedDatabase(MIGRATIONS, "0109");
  const session = db.prepare(
    `INSERT INTO sessions (session_id, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model, state, last_line_seq, endpoint, created_at, updated_at)
    VALUES (?, 'prn', 'hst', 'box', 'per', 'https://github.com/acme/app', 'ClaudeCode', '2.1.4', 'model', ?, 0, '', ?, 1000)`,
  );
  const states = ["Starting", "Running", "Idle", "Stopping", "Stopped", "Failed"];
  db.exec("BEGIN");
  for (let at = 0; at < live; at++) session.run(`live-${at}`, states[at % states.length] ?? "Idle", at);
  for (let at = 0; at < archived; at++) session.run(`archived-${at}`, "Archived", at);
  db.exec("COMMIT");
  db.exec(readFileSync(new URL("0109_session_names.sql", MIGRATIONS), "utf8"));
  return db;
};

test("session names give every session that is not archived a distinct two-word name and leave archived ones unnamed", () => {
  const db = seeded(600, 300);

  const live = db
    .prepare(`SELECT name FROM sessions WHERE state != 'Archived' ORDER BY session_id`)
    .all()
    .map((row) => String(row.name));
  assert.equal(live.length, 600);
  assert.equal(new Set(live).size, 600);
  for (const name of live) assert.ok(SessionBaseSchema.shape.name.safeParse(name).success, name);
  assert.deepEqual(
    { ...db.prepare(`SELECT COUNT(name) AS named FROM sessions WHERE state = 'Archived'`).get() },
    {
      named: 0,
    },
  );
  assert.throws(
    () => db.prepare("UPDATE sessions SET name = ? WHERE session_id = 'live-1'").run(live[0] ?? ""),
    /UNIQUE constraint failed: sessions\.name/,
  );
});

test("session names past the 59904-name space leave the oldest sessions unnamed and still migrate", () => {
  const db = seeded(59906, 0);

  assert.deepEqual(
    { ...db.prepare("SELECT COUNT(name) AS named, COUNT(DISTINCT name) AS distinct_names FROM sessions").get() },
    { named: 59904, distinct_names: 59904 },
  );
  assert.deepEqual(
    db
      .prepare("SELECT session_id FROM sessions WHERE name IS NULL ORDER BY session_id")
      .all()
      .map((row) => row.session_id),
    ["live-0", "live-1"],
  );
});
