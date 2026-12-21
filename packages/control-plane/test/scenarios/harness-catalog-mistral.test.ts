import assert from "node:assert/strict";
import { test } from "node:test";
import { HarnessCatalogEntrySchema } from "@tumpel/schemas";
import { listItems } from "../listed.ts";
import { World } from "./harness/world.ts";

test("the harness list carries Mistral Vibe 3.2.0 on a Mistral API key and the amd64 wheel", async (t) => {
  const world = await World.open();
  t.after(() => world.close());

  const listed = await world.fetch(world.owner, "GET", "/v1/harnesses");
  assert.equal(listed.status, 200);
  const entries = listItems(HarnessCatalogEntrySchema).parse(await listed.json());

  assert.deepEqual(
    entries.find((entry) => entry.harness === "MistralAgent"),
    {
      harness: "MistralAgent",
      harnessVersion: "3.2.0",
      compactTranscript: false,
      goals: false,
      credentialChoice: "CatalogOrder",
      credentials: [
        {
          provider: "Mistral",
          kind: "ApiKey",
          variable: "MISTRAL_API_KEY",
          fixed: [],
          arguments: [],
          costBasis: "NotReported",
          modelSupport: { kind: "Listed", models: ["mistral-large-4-0"] },
        },
      ],
      personaFilePaths: [".vibe/config.toml", ".vibe/AGENTS.md"],
      installRecipe: {
        kind: "UvTool",
        package: "mistral-vibe",
        packageVersion: "3.2.0",
        python: "3.14",
        wheels: [
          {
            architecture: "Amd64",
            url: "https://files.pythonhosted.org/packages/39/79/9707f4ccb7326655f37d166024284024ea6ff187cc59c3b488b623a158c0/mistral_vibe-3.2.0-cp312-abi3-manylinux_2_28_x86_64.whl",
            sha256: "9dcc7cce94405869af50c3f8ea2f7026ef71425000314379f9d01119ba6f1bb8",
          },
        ],
      },
    },
  );
});
