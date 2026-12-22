import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ArchiveSessionResultSchema,
  BulkSessionEditResultSchema,
  ControlPlaneLimitsSchema,
  SetSessionTagsResultSchema,
} from "@tumpel/schemas";
import { createTestHarness, unstable_readConfig } from "wrangler";
import { z } from "zod";

test("stopped session edits stay within their measured row and request budgets", async (t) => {
  const config = unstable_readConfig({ config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)) });
  const limits = ControlPlaneLimitsSchema.parse(config.vars.TUMPEL_LIMITS);
  const server = createTestHarness({
    workers: [
      {
        config: {
          name: "session-edit-baseline",
          main: fileURLToPath(new URL("./session-edit-baseline.worker.ts", import.meta.url)),
          compatibility_date: config.compatibility_date,
          rules: config.rules,
          vars: {
            ...config.vars,
            SECRETS_KEK: Buffer.alloc(32).toString("base64"),
            TUMPEL_LIMITS: { ...limits, configured: [{ measure: "Requests", window: "Hour", limit: 4 }] },
          },
          d1_databases: config.d1_databases,
          ratelimits: config.ratelimits,
          queues: { producers: config.queues.producers },
          durable_objects: {
            bindings: [
              { name: "TENANT", class_name: "SessionEditBaseline" },
              { name: "EVENTS", class_name: "EventChannel" },
            ],
          },
          migrations: [{ tag: "v1", new_sqlite_classes: ["SessionEditBaseline", "EventChannel"] }],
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
  assert.equal(measured.tagRows, 9);
  assert.equal(measured.archived.kind, "Archived");
  assert.equal(measured.archived.session.state, "Archived");
  assert.equal(measured.archiveRows, 8);

  const bulkResponse = await server.fetch("/bulk");
  const bulkBody = await bulkResponse.text();
  assert.equal(bulkResponse.status, 200, bulkBody);
  const edit = z.object({ result: BulkSessionEditResultSchema, rows: z.number(), writes: z.number() });
  const bulk = z
    .object({
      first: z.string(),
      second: z.string(),
      missing: z.string(),
      tagged: edit,
      archived: edit,
      snapshots: z.number(),
    })
    .parse(JSON.parse(bulkBody));
  const expectedOrder = [bulk.first, bulk.missing, bulk.second];
  assert.deepEqual(
    bulk.tagged.result.results.map(({ sessionId }) => sessionId),
    expectedOrder,
  );
  assert.deepEqual(
    bulk.archived.result.results.map(({ sessionId }) => sessionId),
    expectedOrder,
  );
  assert.deepEqual(
    bulk.tagged.result.results.map((item) => (item.kind === "Edited" ? item.session.tags : item.problem.code)),
    [["release", "review"], "NotFound", ["release", "review"]],
  );
  assert.deepEqual(
    bulk.archived.result.results.map((item) => (item.kind === "Edited" ? item.session.state : item.problem.code)),
    ["Archived", "NotFound", "Archived"],
  );
  assert.equal(bulk.tagged.writes, 1);
  assert.equal(bulk.archived.writes, 1);
  assert.equal(bulk.tagged.rows, 18);
  assert.equal(bulk.archived.rows, 23);
  assert.equal(bulk.snapshots, 0);
});
