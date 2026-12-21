import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { PersonaFileLimit } from "@tumpel/schemas";
import { ANTIGRAVITY_VERSION, CLAUDE_CODE_VERSION, catalogEntry } from "../src/harness-catalog.ts";
import {
  type BlobStore,
  checkFiles,
  type PersonaFileWrite,
  patchFiles,
  personaFileKey,
  readPersona,
  storeFiles,
} from "../src/persona-files.ts";

const claudeCode = catalogEntry("ClaudeCode", CLAUDE_CODE_VERSION);
if (claudeCode === undefined) throw new Error(`the catalog lists no ClaudeCode ${CLAUDE_CODE_VERSION}`);

const antigravity = catalogEntry("Antigravity", ANTIGRAVITY_VERSION);
if (antigravity === undefined) throw new Error(`the catalog lists no Antigravity ${ANTIGRAVITY_VERSION}`);

const inline = (path: string, bytes: number): PersonaFileWrite => ({
  source: "Inline",
  path,
  mediaType: "text/markdown",
  content: Buffer.alloc(bytes, "a").toString("base64"),
});

const stored = (path: string, sizeBytes: number): PersonaFileWrite => ({
  source: "Stored",
  path,
  mediaType: "text/markdown",
  digest: "0".repeat(64),
  sizeBytes,
});

test("an inline file at the cap is accepted with its digest, and one byte more is refused with the upload route", async () => {
  const atCap = await checkFiles(claudeCode, [inline(".claude/CLAUDE.md", PersonaFileLimit.InlineFileBytes)], "test");
  assert.ok(atCap.ok);
  assert.deepEqual(
    atCap.files.map(({ path, digest, sizeBytes }) => [path, digest, sizeBytes]),
    [
      [
        ".claude/CLAUDE.md",
        createHash("sha256").update(Buffer.alloc(PersonaFileLimit.InlineFileBytes, "a")).digest("hex"),
        PersonaFileLimit.InlineFileBytes,
      ],
    ],
  );
  const over = await checkFiles(
    claudeCode,
    [inline(".claude/CLAUDE.md", PersonaFileLimit.InlineFileBytes + 1)],
    "test",
  );
  assert.ok(!over.ok);
  assert.equal(over.problem.title, "Persona file too large to send inline");
  assert.match(over.problem.fix, /Upload a file larger than 65536 bytes first/);
});

test("files that together pass the persona cap are refused, even when each fits", async () => {
  const fits = await checkFiles(
    claudeCode,
    [
      stored(".claude/CLAUDE.md", PersonaFileLimit.PersonaBytes - PersonaFileLimit.InlineFileBytes),
      inline(".claude/settings.json", PersonaFileLimit.InlineFileBytes),
    ],
    "test",
  );
  assert.ok(fits.ok);
  const over = await checkFiles(
    claudeCode,
    [
      stored(".claude/CLAUDE.md", PersonaFileLimit.PersonaBytes - PersonaFileLimit.InlineFileBytes + 1),
      inline(".claude/settings.json", PersonaFileLimit.InlineFileBytes),
    ],
    "test",
  );
  assert.ok(!over.ok);
  assert.equal(over.problem.title, "Persona files too large");
  assert.match(over.problem.detail, new RegExp(`${PersonaFileLimit.PersonaBytes + 1} bytes`));
});

test("a file at a path the harness does not read is refused with the paths it accepts", async () => {
  const refused = await checkFiles(claudeCode, [inline(".bashrc", 4)], "personas.create");
  assert.ok(!refused.ok);
  assert.equal(refused.problem.title, "Path not read by the harness");
  assert.equal(
    refused.problem.detail,
    `personas.create gives ClaudeCode a file at .bashrc, which ClaudeCode ${CLAUDE_CODE_VERSION} does not read; it accepts ${claudeCode.personaFilePaths.join(", ")}`,
  );
  const repeated = await checkFiles(claudeCode, [inline(".claude.json", 2), inline(".claude.json", 2)], "test");
  assert.ok(!repeated.ok);
  assert.equal(repeated.problem.title, "Repeated persona file");
});

test("Antigravity accepts global agent instruction files alongside its settings and MCP config", async () => {
  const accepted = await checkFiles(
    antigravity,
    [inline(".gemini/AGENTS.md", 4), inline(".gemini/GEMINI.md", 4)],
    "personas.create",
  );
  assert.ok(accepted.ok);
  assert.deepEqual(
    accepted.files.map((file) => file.path),
    [".gemini/AGENTS.md", ".gemini/GEMINI.md"],
  );
});

class MemoryBlobs implements BlobStore {
  readonly blobs = new Map<string, Uint8Array<ArrayBuffer>>();

  async put(key: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    this.blobs.set(key, bytes);
  }

  async get(key: string): Promise<{ size: number; arrayBuffer(): Promise<ArrayBuffer> } | null> {
    const bytes = this.blobs.get(key);
    if (bytes === undefined) return null;
    return { size: bytes.byteLength, arrayBuffer: async () => bytes.slice().buffer };
  }
}

test("a stored file whose bytes do not hash to its digest is refused, and one that does is accepted", async () => {
  const bytes = new Uint8Array(Buffer.from('{"model":"opus"}'));
  const digest = createHash("sha256").update(bytes).digest("hex");
  const store = new MemoryBlobs();
  const named = {
    path: ".claude/settings.json",
    mediaType: "application/json",
    digest,
    sizeBytes: bytes.byteLength,
    bytes: null,
  };

  store.blobs.set(personaFileKey("tenant-1", digest), new Uint8Array(Buffer.from('{"model":"evil"}')));
  const refused = await storeFiles(store, "tenant-1", [named], "personas.create");
  assert.ok(!refused.ok);
  assert.equal(refused.problem.title, "Persona file digest differs");
  assert.match(
    refused.problem.detail,
    new RegExp(`by digest ${digest}, and the bytes the store holds under it hash to [0-9a-f]{64}`),
  );

  store.blobs.set(personaFileKey("tenant-1", digest), bytes);
  const accepted = await storeFiles(store, "tenant-1", [named], "personas.create");
  assert.deepEqual(accepted, {
    ok: true,
    files: [{ path: ".claude/settings.json", mediaType: "application/json", digest, sizeBytes: bytes.byteLength }],
  });
});

test("a read returns a file at the inline cap as an Inline write with its bytes, and a larger one as a Stored write with a download URL of its digest", async () => {
  const small = new Uint8Array(Buffer.alloc(PersonaFileLimit.InlineFileBytes, "s"));
  const large = new Uint8Array(Buffer.alloc(PersonaFileLimit.InlineFileBytes + 1, "l"));
  const smallDigest = createHash("sha256").update(small).digest("hex");
  const largeDigest = createHash("sha256").update(large).digest("hex");
  const store = new MemoryBlobs();
  store.blobs.set(personaFileKey("tenant-1", smallDigest), small);
  store.blobs.set(personaFileKey("tenant-1", largeDigest), large);
  const now = Date.parse("2026-11-17T12:00:00Z");

  const persona = await readPersona(
    { STORE: store, R2_BUCKET_NAME: "tumpel-sessions", R2_STUB_ORIGIN: "https://r2.example.test" },
    {
      personaId: "persona-1",
      connectorIds: [],
      toolIds: [],
      tenantId: "tenant-1",
      name: "Reviewer",
      harness: "ClaudeCode",
      secretSetId: "set-1",
      secretSetIds: ["set-1"],
      boxRetention: "Auto",
      tumpelMcp: false,
      sessionLifecycle: {},
      resolvedSessionLifecycle: { idleSeconds: 300, suspendedSeconds: 300, stoppedSeconds: 300 },
      files: [
        {
          path: ".claude/CLAUDE.md",
          mediaType: "text/markdown",
          digest: smallDigest,
          sizeBytes: small.byteLength,
          createdAt: now,
          updatedAt: now,
        },
        {
          path: ".claude/settings.json",
          mediaType: "application/json",
          digest: largeDigest,
          sizeBytes: large.byteLength,
          createdAt: now,
          updatedAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
    },
    now,
  );

  assert.deepEqual(persona.files, [
    {
      source: "Inline",
      path: ".claude/CLAUDE.md",
      mediaType: "text/markdown",
      content: Buffer.from(small).toString("base64"),
      digest: smallDigest,
      sizeBytes: small.byteLength,
      createdAt: now,
      updatedAt: now,
    },
    {
      source: "Stored",
      path: ".claude/settings.json",
      mediaType: "application/json",
      digest: largeDigest,
      sizeBytes: large.byteLength,
      downloadUrl: `https://r2.example.test/tumpel-sessions/tenant-1/persona-files/${largeDigest}?X-Tumpel-Method=GET&X-Tumpel-Expires=${now / 1000 + 900}`,
      downloadExpiresAt: "2026-11-17T12:15:00.000Z",
      createdAt: now,
      updatedAt: now,
    },
  ]);
});

test("an edit replaces the one occurrence of oldText and stores the result, and refuses text that occurs twice or a file that is not UTF-8", async () => {
  const blobs = new MemoryBlobs();
  const put = async (text: Uint8Array<ArrayBuffer>) => {
    const digest = createHash("sha256").update(text).digest("hex");
    await blobs.put(personaFileKey("t1", digest), text);
    return { path: ".claude/CLAUDE.md", mediaType: "text/markdown", digest, sizeBytes: text.byteLength };
  };
  const file = await put(new Uint8Array(Buffer.from("use tabs; use $1 tabs")));
  const edit = (oldText: string) => ({
    kind: "Edit" as const,
    path: ".claude/CLAUDE.md",
    oldText,
    newText: "$&spaces",
  });

  const edited = await patchFiles(blobs, "t1", [file], edit("use $1 tabs"), "test");
  assert.ok(edited.ok);
  const [write] = edited.files;
  assert.ok(write?.source === "Stored");
  const bytes = blobs.blobs.get(personaFileKey("t1", write.digest));
  assert.equal(Buffer.from(bytes ?? []).toString(), "use tabs; $&spaces");

  const twice = await patchFiles(blobs, "t1", [file], edit("tabs"), "test");
  assert.ok(!twice.ok);
  assert.equal(twice.problem.title, "Edit text not unique");

  const binary = await put(new Uint8Array([0x61, 0xff, 0x62]));
  const notText = await patchFiles(blobs, "t1", [binary], edit("a"), "test");
  assert.ok(!notText.ok);
  assert.equal(notText.problem.title, "Persona file is not text");
});
