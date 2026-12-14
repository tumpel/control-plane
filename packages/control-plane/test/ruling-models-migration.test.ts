import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { migratedDatabase } from "./scenarios/harness/runtime.ts";

const MIGRATIONS = new URL("../migrations/tenant/", import.meta.url);

test("a ruling from before the outcome tables keeps the model that answered it, not its arbiter's later model", () => {
  const db = migratedDatabase(MIGRATIONS, "0135");
  db.exec(`INSERT INTO secret_sets (secret_set_id, name, created_at, updated_at) VALUES ('set', 'openrouter', 0, 0)`);
  db.exec(`INSERT INTO arbiters (arbiter_id, tenant_id, name, provider, model, secret_set_id, created_at, updated_at)
    VALUES ('arb', 'tnt', 'judge', 'OpenRouter', 'typesafe/jev-1.14', 'set', 0, 0)`);
  db.exec(`INSERT INTO rulings (ruling_id, arbiter_id, provider, model, principal_id, question, pick, confidence, input_tokens,
      output_tokens, latency_milliseconds, document_key, document_digest, document_size, created_at)
    VALUES ('rul', 'arb', 'OpenRouter', 'typesafe/jev-1.14.0', 'prn', 'Does it pass?', 'pass', 0.9, 64, 1, 120, 'key', 'digest', 10, 1)`);
  db.exec(`UPDATE arbiters SET model = 'typesafe/jev-1.15' WHERE arbiter_id = 'arb'`);

  db.exec(readFileSync(new URL("0135_ruling_outcomes.sql", MIGRATIONS), "utf8"));

  assert.deepEqual(
    db
      .prepare("SELECT ruling_id, model FROM ruling_arbiter_models")
      .all()
      .map((row) => ({ ...row })),
    [{ ruling_id: "rul", model: "typesafe/jev-1.14.0" }],
  );
});
