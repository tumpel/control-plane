import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigPlanSchema } from "@tumpel/schemas";
import { CLAUDE_CODE_VERSION } from "../../src/harness-catalog.ts";
import { World } from "./harness/world.ts";

test("config apply and secret rotation preserve tenant rows written", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const config = {
    personas: [
      {
        name: "Reviewer",
        harness: "ClaudeCode",
        secretSetName: "review",
        connectorNames: [],
        files: [{ path: ".claude/CLAUDE.md", from: "review.md" }],
      },
    ],
    secretSets: [
      {
        name: "review",
        secrets: [{ kind: "Variable", name: "REVIEW_TOKEN", valueFrom: { env: "REVIEW_TOKEN" } }],
      },
    ],
    harnessPins: [{ harness: "ClaudeCode", harnessVersion: CLAUDE_CODE_VERSION }],
    hosts: [],
  };
  const apply = async (value: string) => {
    const before = world.rowsWritten(world.owner);
    const response = await world.fetch(
      world.owner,
      "POST",
      "/v1/tenant-config/apply",
      JSON.stringify({
        config,
        files: [
          {
            source: "Inline",
            mediaType: "text/plain",
            from: "review.md",
            content: Buffer.from("Review the diff.").toString("base64"),
          },
        ],
        secretValues: [{ env: "REVIEW_TOKEN", value }],
        expiryValues: [],
      }),
    );
    assert.equal(response.status, 200, await response.clone().text());
    return {
      rows: world.rowsWritten(world.owner) - before,
      changes: ConfigPlanSchema.parse(await response.json()).changes.map(({ action, resource }) => [action, resource]),
    };
  };

  const applied = await apply("first-value");
  assert.deepEqual(applied.changes, [
    ["Create", "SecretSet"],
    ["Create", "Persona"],
    ["Delete", "Persona"],
    ["Delete", "SecretSet"],
    ["Create", "HarnessPin"],
  ]);
  assert.equal(applied.rows, 26, "config apply");

  await world.tick(1_000);
  const rotated = await apply("second-value");
  assert.deepEqual(rotated.changes, [["Rewrite", "SecretSet"]]);
  assert.equal(rotated.rows, 7, "secret rotation");
});
