import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigPlanSchema } from "@tumpel/schemas";
import { CLAUDE_CODE_VERSION } from "../../src/harness-catalog.ts";
import { CLAUDE_CODE_AMD64_RELEASE } from "../release-fixture.ts";
import { World } from "./harness/world.ts";

test("config apply and secret rotation preserve tenant rows written", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.releases.put("current.json", JSON.stringify(CLAUDE_CODE_AMD64_RELEASE));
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
        files: [{ source: "Inline", from: "review.md", content: Buffer.from("Review the diff.").toString("base64") }],
        secretValues: [{ env: "REVIEW_TOKEN", value }],
        expiryValues: [],
      }),
    );
    assert.equal(response.status, 200, await response.clone().text());
    await world.settle();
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
  t.diagnostic(`config apply writes ${applied.rows} rows`);

  await world.tick(1_000);
  const rotated = await apply("second-value");
  assert.deepEqual(rotated.changes, [["Rewrite", "SecretSet"]]);
  t.diagnostic(`secret rotation writes ${rotated.rows} rows`);
});
