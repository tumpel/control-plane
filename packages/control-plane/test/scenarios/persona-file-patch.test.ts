import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ConnectorSchema, PersonaMetadataListSchema, PersonaSchema } from "@tumpel/schemas";
import { z } from "zod";
import { World } from "./harness/world.ts";

test("a file Put and Remove over REST and MCP keep every other persona field and file", async (t) => {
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
  const read = async () =>
    PersonaSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/personas/${before.personaId}`)).json());
  const overRest = async (patch: object) => {
    const response = await world.fetch(
      world.owner,
      "POST",
      `/v1/personas/${before.personaId}/file-patches`,
      JSON.stringify(patch),
    );
    assert.equal(response.status, 200);
    return PersonaSchema.parse(await response.json());
  };
  const overMcp = async (patch: object) => {
    const response = await world.fetch(
      world.owner,
      "POST",
      "/mcp",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "tumpel_persona_patch_file", arguments: { personaId: before.personaId, ...patch } },
      }),
    );
    assert.equal(response.status, 200);
    const reply = z.object({ result: z.object({ content: z.array(z.object({ text: z.string() })) }) });
    const text = reply.parse(await response.json()).result.content[0]?.text;
    assert.ok(text);
    return PersonaSchema.parse(JSON.parse(text));
  };

  for (const patchFile of [overRest, overMcp]) {
    const bytes = Buffer.from("Review.\n");
    const added = await patchFile({
      kind: "Put",
      file: { source: "Inline", path: ".claude/CLAUDE.md", content: bytes.toString("base64") },
    });
    assert.deepEqual(added, {
      ...before,
      files: [
        {
          source: "Inline",
          path: ".claude/CLAUDE.md",
          content: bytes.toString("base64"),
          digest: createHash("sha256").update(bytes).digest("hex"),
          sizeBytes: bytes.byteLength,
          createdAt: added.updatedAt,
          updatedAt: added.updatedAt,
        },
        ...before.files,
      ],
      updatedAt: added.updatedAt,
    });
    assert.deepEqual(await read(), added);

    const removed = await patchFile({ kind: "Remove", path: ".claude/CLAUDE.md" });
    assert.deepEqual(removed, { ...before, updatedAt: removed.updatedAt });
    assert.deepEqual(await read(), removed);
  }
});
