import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { SessionBaseSchema } from "@tumpel/schemas";
import { migratedDatabase } from "./scenarios/harness/runtime.ts";

const MIGRATIONS = new URL("../migrations/tenant/", import.meta.url);

test("session names give every existing session a two-word name, distinct among the sessions that are not archived", () => {
  const db = migratedDatabase(MIGRATIONS, "0109");
  const session = db.prepare(
    `INSERT INTO sessions (session_id, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model, state, last_line_seq, endpoint, created_at, updated_at)
    VALUES (?, 'prn', 'hst', 'box', 'per', 'https://github.com/acme/app', 'ClaudeCode', '2.1.4', 'model', ?, 0, '', 1000, 1000)`,
  );
  const states = ["Starting", "Running", "Idle", "Stopping", "Stopped", "Failed"];
  for (let at = 0; at < 600; at++) session.run(`live-${at}`, states[at % states.length] ?? "Idle");
  for (let at = 0; at < 300; at++) session.run(`archived-${at}`, "Archived");

  db.exec(readFileSync(new URL("0109_session_names.sql", MIGRATIONS), "utf8"));

  const named = (archived: boolean): string[] =>
    db
      .prepare(`SELECT name FROM sessions WHERE (state = 'Archived') = ? ORDER BY session_id`)
      .all(archived ? 1 : 0)
      .map((row) => String(row.name));
  const live = named(false);
  assert.equal(live.length, 600);
  assert.equal(new Set(live).size, 600);
  const archived = named(true);
  assert.equal(archived.length, 300);
  for (const name of [...live, ...archived]) assert.ok(SessionBaseSchema.shape.name.safeParse(name).success, name);
  assert.throws(
    () => db.prepare("UPDATE sessions SET name = ? WHERE session_id = 'live-1'").run(live[0] ?? ""),
    /UNIQUE constraint failed: sessions\.name/,
  );
});
