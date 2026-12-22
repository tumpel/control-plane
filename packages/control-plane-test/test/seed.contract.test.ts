import assert from "node:assert/strict";
import { after, test } from "node:test";
import { must } from "@tumpel/control-plane-seed/client";
import { Ledger, startRun } from "@tumpel/control-plane-seed/run";
import { profile, seed } from "@tumpel/control-plane-seed/seed";

const run = await startRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

test("a seeded profile reads back under the run prefix and its ledger removes every record", async () => {
  const seeded = { ...run, ledger: new Ledger() };
  const { personas, secretSets } = await seed(seeded, profile("session"));
  const listed = async () => ({
    personas: must(
      await run.api.GET("/v1/personas", { params: { query: { search: run.prefix } } }),
      "GET /v1/personas",
    ).items.filter(({ name }) => name.startsWith(run.prefix)),
    secretSets: must(
      await run.api.GET("/v1/secret-sets", { params: { query: { search: run.prefix } } }),
      "GET /v1/secret-sets",
    ).items.filter(({ name }) => name.startsWith(run.prefix)),
  });

  const before = await listed();
  assert.deepEqual(
    before.personas.map(({ name, secretSetId }) => ({ name, secretSetId })),
    [{ name: `${run.prefix}agent`, secretSetId: secretSets.agent?.secretSetId }],
  );
  assert.deepEqual(before.personas[0]?.personaId, personas.agent?.personaId);
  assert.deepEqual(
    before.secretSets.map(({ name, keys }) => ({ name, keys: keys.map((key) => key.name).toSorted() })),
    [{ name: `${run.prefix}agent`, keys: ["ANTHROPIC_API_KEY", "GITHUB_TOKEN"] }],
  );

  await seeded.ledger.clear(run.api);
  assert.deepEqual(await listed(), { personas: [], secretSets: [] });
});
