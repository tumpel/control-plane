import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const migrations = new URL("../migrations/tenant/", import.meta.url);

test("the persona sets migration keeps existing bindings and files", () => {
  const db = new DatabaseSync(":memory:");
  for (const name of readdirSync(migrations).sort()) {
    if (name >= "0113") break;
    db.exec(readFileSync(new URL(name, migrations), "utf8"));
  }
  db.exec(`
    INSERT INTO secret_sets VALUES ('set', 'Default', 1, 1);
    INSERT INTO personas (persona_id, tenant_id, name, harness, secret_set_id, created_at, updated_at)
    VALUES ('persona', 'tenant', 'Default', 'ClaudeCode', 'set', 1, 1);
    INSERT INTO persona_files (persona_id, path, digest, size_bytes, created_at, updated_at)
    VALUES ('persona', '.claude/CLAUDE.md', 'digest', 10, 1, 1);
  `);
  db.exec(readFileSync(new URL("0113_persona_secret_sets.sql", migrations), "utf8"));
  const binding = db.prepare("SELECT secret_set_id FROM persona_secret_sets WHERE persona_id = 'persona'").get();
  assert.equal(binding?.secret_set_id, "set");
  const file = db.prepare("SELECT digest FROM persona_files WHERE persona_id = 'persona'").get();
  assert.equal(file?.digest, "digest");
  assert.throws(() => db.exec("DELETE FROM secret_sets WHERE secret_set_id = 'set'"), /FOREIGN KEY/);
  db.close();
});
