import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ArchiveSessionResultSchema, SetSessionTagsResultSchema } from "@tumpel/schemas";
import { createTestHarness, unstable_readConfig } from "wrangler";
import { z } from "zod";

test("measure tenant rows written by single-session edits", async (t) => {
  const config = unstable_readConfig({ config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)) });
  const server = createTestHarness({
    workers: [
      {
        config: {
          name: "session-edit-baseline",
          main: fileURLToPath(new URL("./session-edit-baseline.worker.ts", import.meta.url)),
          compatibility_date: config.compatibility_date,
          rules: config.rules,
          vars: { ...config.vars, SECRETS_KEK: Buffer.alloc(32).toString("base64") },
          durable_objects: { bindings: [{ name: "TENANT", class_name: "SessionEditBaseline" }] },
          migrations: [{ tag: "v1", new_sqlite_classes: ["SessionEditBaseline"] }],
        },
      },
    ],
  });
  t.after(() => server.close());
  await server.listen();
  const response = await server.fetch("/");
  const body = await response.text();
  assert.equal(response.status, 200, body);
  const measured = ArchiveSessionResultSchema.extend(SetSessionTagsResultSchema.shape)
    .extend({ tagRows: z.number(), archiveRows: z.number() })
    .parse(JSON.parse(body));
  assert.equal(measured.tagged.kind, "Tagged");
  assert.deepEqual(measured.tagged.session.tags, ["release", "review"]);
  assert.equal(measured.archived.kind, "Archived");
  assert.equal(measured.archived.session.state, "Archived");
  t.diagnostic(`Set tags wrote ${measured.tagRows} rows. Archive wrote ${measured.archiveRows} rows.`);
});
