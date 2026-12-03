import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectorSchema, PersonaMetadataListSchema, PersonaSchema } from "@tumpel/schemas";
import { z } from "zod";
import { World } from "./harness/world.ts";

test("a file patch over REST and MCP keeps every other persona field and file", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const [defaults] = PersonaMetadataListSchema.parse(
    await (await world.fetch(world.owner, "GET", "/v2/personas")).json(),
  );
  assert.ok(defaults);
  const connector = ConnectorSchema.parse(
    await (
      await world.fetch(
        world.owner,
        "POST",
        "/v1/static-connectors",
        JSON.stringify({ name: "Recall", url: "https://recall.example.com/mcp" }),
      )
    ).json(),
  );
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/personas",
    JSON.stringify({
      name: "ultra",
      harness: "ClaudeCode",
      secretSetId: defaults.secretSetId,
      connectorIds: [connector.connectorId],
      boxMemoryMib: 4096,
      boxDiskMib: 65536,
      boxRetention: "Warm",
      tumpelMcp: true,
      files: [{ source: "Inline", path: ".claude/settings.json", content: Buffer.from("{}").toString("base64") }],
    }),
  );
  assert.equal(created.status, 200);
  const before = PersonaSchema.parse(await created.json());

  const put = await world.fetch(
    world.owner,
    "POST",
    `/v1/personas/${before.personaId}/file-patches`,
    JSON.stringify({
      kind: "Put",
      file: { source: "Inline", path: ".claude/CLAUDE.md", content: Buffer.from("Review.\n").toString("base64") },
    }),
  );
  assert.equal(put.status, 200);
  const added = PersonaSchema.parse(await put.json());
  const [claudeMd, settings] = added.files;
  assert.equal(claudeMd?.path, ".claude/CLAUDE.md");
  assert.deepEqual(added, { ...before, files: [claudeMd, settings], updatedAt: added.updatedAt });
  assert.deepEqual(
    PersonaSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/personas/${before.personaId}`)).json()),
    added,
  );

  const removal = await world.fetch(
    world.owner,
    "POST",
    "/mcp",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "tumpel_persona_patch_file",
        arguments: { personaId: before.personaId, kind: "Remove", path: ".claude/CLAUDE.md" },
      },
    }),
  );
  assert.equal(removal.status, 200);
  const reply = z.object({ result: z.object({ content: z.array(z.object({ text: z.string() })) }) });
  const text = reply.parse(await removal.json()).result.content[0]?.text;
  assert.ok(text);
  const removed = PersonaSchema.parse(JSON.parse(text));
  assert.deepEqual(removed, { ...before, updatedAt: removed.updatedAt });
  assert.deepEqual(
    PersonaSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/personas/${before.personaId}`)).json()),
    removed,
  );
});
