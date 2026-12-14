import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { migratedDatabase } from "./scenarios/harness/runtime.ts";

const MIGRATIONS = new URL("../migrations/tenant/", import.meta.url);

test("secret set revisions keep a handover made before the upgrade apart from a replacement written before it", () => {
  const db = migratedDatabase(MIGRATIONS, "0138");
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec(`
    INSERT INTO secret_sets (secret_set_id, name, created_at, updated_at) VALUES ('set', 'Codex', 1000, 1001);
    INSERT INTO secret_values (secret_set_id, name, kind, sealed, updated_at) VALUES
      ('set', 'CODEX_AUTH_JSON', 'CredentialFile', 'replacement', 1001),
      ('set', 'CLAUDE_CODE_OAUTH_TOKEN', 'SubscriptionToken', 'unchanged', 1000);
    INSERT INTO credential_handover_holders (credential_handover_id, secret_set_id, member_name, member_updated_at) VALUES
      ('before-replacement', 'set', 'CODEX_AUTH_JSON', 1000),
      ('unchanged', 'set', 'CLAUDE_CODE_OAUTH_TOKEN', 1000);
  `);

  db.exec(readFileSync(new URL("0138_secret_set_revisions.sql", MIGRATIONS), "utf8"));

  const refreshable = db
    .prepare(
      `SELECT h.credential_handover_id FROM credential_handover_holders h
      JOIN secret_values v ON v.secret_set_id = h.secret_set_id AND v.name = h.member_name
        AND v.revision = h.member_revision
      ORDER BY h.credential_handover_id`,
    )
    .all()
    .map((row) => row.credential_handover_id);
  assert.deepEqual(refreshable, ["unchanged"]);
  assert.deepEqual({ ...db.prepare("SELECT revision FROM secret_sets").get() }, { revision: 1001 });
});
