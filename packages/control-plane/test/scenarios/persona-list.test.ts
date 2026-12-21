import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaMetadataListSchema, PersonaPageSchema } from "@tumpel/schemas";
import { z } from "zod";
import { World } from "./harness/world.ts";

test("MCP lists file metadata without content or SQL writes", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const defaults = await world.fetch(world.owner, "GET", "/v2/personas");
  assert.equal(defaults.status, 200);
  const [persona] = PersonaMetadataListSchema.parse(await defaults.json()).items;
  assert.ok(persona);
  const patched = await world.fetch(
    world.owner,
    "POST",
    `/v1/personas/${persona.personaId}/file-patches`,
    JSON.stringify({
      kind: "Put",
      file: {
        source: "Inline",
        mediaType: "text/plain",
        path: ".claude/CLAUDE.md",
        content: Buffer.from("Review carefully.\n").toString("base64"),
      },
    }),
  );
  assert.equal(patched.status, 200);
  const rowsBefore = world.rowsWritten(world.owner);
  const centralRowsBefore = world.db.sql.rowsWritten;
  const response = await world.fetch(
    world.owner,
    "POST",
    "/mcp",
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tumpel_persona_list" } }),
  );
  assert.equal(response.status, 200);
  assert.equal(world.rowsWritten(world.owner) - rowsBefore, 0);
  assert.equal(world.db.sql.rowsWritten - centralRowsBefore, 0);
  const reply = z.object({ result: z.object({ content: z.array(z.object({ text: z.string() })) }) });
  const text = reply.parse(await response.json()).result.content[0]?.text;
  assert.ok(text);
  assert.equal(text.includes('"content"'), false);
  assert.equal(text.includes('"downloadUrl"'), false);
  const [listed] = PersonaMetadataListSchema.parse(JSON.parse(text)).items;
  assert.equal(listed?.personaId, persona.personaId);
  assert.equal(listed?.files[0]?.path, ".claude/CLAUDE.md");
});

test("a name-ordered persona page whose name starts with a byte-order mark continues through its cursor", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const listed = await world.fetch(world.owner, "GET", "/v1/personas");
  const [defaults] = PersonaPageSchema.parse(await listed.json()).items;
  assert.ok(defaults);
  for (const name of ["﻿alpha", "beta"]) {
    const created = await world.fetch(
      world.owner,
      "POST",
      "/v1/personas",
      JSON.stringify({
        name,
        harness: "ClaudeCode",
        secretSetId: defaults.secretSetId,
        secretSetIds: [defaults.secretSetId],
        connectorIds: [],
      }),
    );
    assert.equal(created.status, 200, await created.clone().text());
  }
  const page = async (after?: string) => {
    const query = new URLSearchParams({
      order: "NameDescending",
      limit: "1",
      ...(after === undefined ? {} : { after }),
    });
    const response = await world.fetch(world.owner, "GET", `/v1/personas?${query}`);
    assert.equal(response.status, 200, await response.clone().text());
    return PersonaPageSchema.parse(await response.json());
  };
  const first = await page();
  assert.deepEqual(
    first.items.map(({ name }) => name),
    ["\ufeffalpha"],
  );
  assert.ok(first.nextCursor);
  const second = await page(first.nextCursor);
  assert.equal(second.items.length, 1);
  assert.notEqual(second.items[0]?.name, "\ufeffalpha");
});
