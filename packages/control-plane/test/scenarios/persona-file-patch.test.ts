import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ConnectorSchema, PersonaMetadataListSchema, PersonaSchema, ProblemSchema } from "@tumpel/schemas";
import { z } from "zod";
import type { TenantHandlers } from "../../src/tenant-api.ts";
import { PRINCIPAL_ID, World } from "./harness/world.ts";

type Sent = { ok: true; persona: z.infer<typeof PersonaSchema> } | { ok: false; code: string };

const ultra = async (world: World) => {
  const [defaults] = PersonaMetadataListSchema.parse(
    await (await world.fetch(world.owner, "GET", "/v2/personas")).json(),
  ).items;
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
      files: [
        {
          source: "Inline",
          mediaType: "text/plain",
          path: ".claude/settings.json",
          content: Buffer.from("{}").toString("base64"),
        },
      ],
    }),
  );
  assert.equal(created.status, 200);
  const before = PersonaSchema.parse(await created.json());
  const read = async () =>
    PersonaSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/personas/${before.personaId}`)).json());
  const overRest = async (patch: object): Promise<Sent> => {
    const response = await world.fetch(
      world.owner,
      "POST",
      `/v1/personas/${before.personaId}/file-patches`,
      JSON.stringify(patch),
    );
    const body = await response.json();
    return response.status === 200
      ? { ok: true, persona: PersonaSchema.parse(body) }
      : { ok: false, code: ProblemSchema.parse(body).code };
  };
  const overMcp = async (patch: object): Promise<Sent> => {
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
    const reply = z.object({
      result: z.object({ content: z.array(z.object({ text: z.string() })), isError: z.boolean().optional() }),
    });
    const { result } = reply.parse(await response.json());
    const text = result.content[0]?.text;
    assert.ok(text);
    return result.isError === true
      ? { ok: false, code: text.split(":")[0] ?? text }
      : { ok: true, persona: PersonaSchema.parse(JSON.parse(text)) };
  };
  return { before, read, transports: [overRest, overMcp] };
};

const stored = (sent: Sent) => {
  assert.ok(sent.ok);
  return sent.persona;
};

const put = (path: string, text: string) => ({
  kind: "Put",
  file: { source: "Inline", mediaType: "text/plain", path, content: Buffer.from(text).toString("base64") },
});

test("a file Put and Remove over REST and MCP keep every other persona field and file", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { before, read, transports } = await ultra(world);

  for (const patchFile of transports) {
    const bytes = Buffer.from("Review.\n");
    const added = stored(await patchFile(put(".claude/CLAUDE.md", "Review.\n")));
    assert.deepEqual(added, {
      ...before,
      files: [
        {
          source: "Inline",
          mediaType: "text/plain",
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

    const removed = stored(await patchFile({ kind: "Remove", path: ".claude/CLAUDE.md" }));
    assert.deepEqual(removed, { ...before, updatedAt: removed.updatedAt });
    assert.deepEqual(await read(), removed);
  }
});

test("a file patch keeps a field patch stored after its read and refuses a file change stored after its read", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { before, read, transports } = await ultra(world);
  const { tenantId, personaId } = before;
  const operations = world.tenantOperations() as unknown as Pick<TenantHandlers, "patchPersona" | "patchPersonaFiles">;
  const { patchPersona, patchPersonaFiles } = operations;
  let interleaved: (() => unknown) | null = null;
  t.mock.method(operations, "patchPersonaFiles", (input: Parameters<typeof patchPersonaFiles>[0]) => {
    interleaved?.();
    interleaved = null;
    return patchPersonaFiles(input);
  });
  const withoutClaudeMd = (persona: z.infer<typeof PersonaSchema>) => ({
    ...persona,
    files: persona.files.filter((file) => file.path !== ".claude/CLAUDE.md"),
    updatedAt: before.updatedAt,
  });

  for (const patchFile of transports) {
    const fields = { name: "ultra-renamed", boxRetention: "Off" } as const;
    interleaved = () =>
      patchPersona({
        tenantId,
        caller: { kind: "Person", principalId: PRINCIPAL_ID },
        personaId,
        patch: fields,
        role: "Owner",
        now: Date.now(),
      });
    const patched = stored(await patchFile(put(".claude/CLAUDE.md", "Review.\n")));
    assert.deepEqual(withoutClaudeMd(patched), { ...before, ...fields });
    assert.deepEqual(
      patched.files.map((file) => file.path),
      [".claude/CLAUDE.md", ".claude/settings.json"],
    );
    assert.deepEqual(await read(), patched);

    const held = patched.files.map(({ path, mediaType, digest, sizeBytes }) => ({
      path,
      mediaType,
      digest,
      sizeBytes,
    }));
    const [settings] = held.filter((file) => file.path === ".claude/settings.json");
    assert.ok(settings);
    const files = [...held, { ...settings, path: ".claude.json" }];
    interleaved = () => patchPersonaFiles({ tenantId, personaId, expectedFiles: held, files, now: Date.now() });
    assert.deepEqual(await patchFile({ kind: "Remove", path: ".claude/CLAUDE.md" }), { ok: false, code: "Conflict" });
    const raced = await read();
    assert.deepEqual(
      raced.files.map((file) => file.path),
      [".claude.json", ".claude/CLAUDE.md", ".claude/settings.json"],
    );
    assert.deepEqual({ ...raced, files: patched.files, updatedAt: patched.updatedAt }, patched);

    stored(await patchFile({ kind: "Remove", path: ".claude.json" }));
    stored(await patchFile({ kind: "Remove", path: ".claude/CLAUDE.md" }));
    const reset = await world.fetch(
      world.owner,
      "PATCH",
      `/v1/personas/${personaId}`,
      JSON.stringify({ name: before.name, boxRetention: before.boxRetention }),
    );
    assert.equal(reset.status, 200);
    assert.deepEqual(withoutClaudeMd(await read()), before);
  }
});
