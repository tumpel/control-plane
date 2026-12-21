import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { after, before, test } from "node:test";
import {
  ArbiterSchema,
  ConfigPlanSchema,
  CrewSchema,
  EffectiveHarnessVersionSchema,
  EnrolledHostSchema,
  HostSchema,
  MintedEnrolmentTokenSchema,
  PersonaFileLimit,
  PersonaSchema,
  PersonaSummarySchema,
  ProblemSchema,
  SecretSetPageSchema,
  SecretSetSchema,
} from "@tumpel/schemas";
import { CLAUDE_CODE_VERSION } from "../../src/harness-catalog.ts";
import { listItems } from "../listed.ts";
import { CLAUDE_CODE_AMD64_RELEASE } from "../release-fixture.ts";
import { request } from "./harness/server.ts";
import { World } from "./harness/world.ts";

const EMAIL = "config@example.test";
const SECRET = "sk-ant-e2e-never-printed";
const REVIEWER_MEMORY = "Review the diff for correctness.\n";
const REVIEWER_SETTINGS = '{"permissions":{"defaultMode":"bypassPermissions"}}\n';
const SLOW_APPLY_MS = 500;
const sha256 = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");

const FIXTURE = {
  personas: [
    {
      name: "Reviewer",
      harness: "ClaudeCode",
      secretSetName: "prod",
      connectorNames: [],
      files: [
        { path: ".claude/CLAUDE.md", from: "reviewer/CLAUDE.md" },
        { path: ".claude/settings.json", from: "reviewer/settings.json" },
      ],
    },
  ],
  secretSets: [
    {
      name: "prod",
      secrets: [
        {
          kind: "ApiKey",
          name: "ANTHROPIC_API_KEY",
          provider: "Anthropic",
          valueFrom: { env: "TUMPEL_E2E_ANTHROPIC_KEY" },
        },
      ],
    },
  ],
  harnessPins: [{ harness: "ClaudeCode", harnessVersion: CLAUDE_CODE_VERSION }],
  hosts: [] as { hostId: string; labels: string[] }[],
};

let world: World;
let bearer: Record<string, string>;
let tenant: string;

const getJson = async (path: string): Promise<unknown> => {
  const response = await world.request(path, { headers: bearer });
  assert.equal(response.status, 200, path);
  return response.json();
};

const send = (method: string, path: string, body: unknown): Promise<Response> =>
  world.request(path, {
    method,
    headers: { "content-type": "application/json", ...bearer },
    body: JSON.stringify(body),
  });

const files = (local: Record<string, string>) => ({
  inline: Object.entries(local).map(([from, text]) => ({
    source: "Inline",
    mediaType: "text/plain",
    from,
    content: Buffer.from(text).toString("base64"),
  })),
  digests: Object.entries(local).map(([from, text]) => ({
    from,
    mediaType: "text/plain",
    digest: sha256(text),
    sizeBytes: Buffer.byteLength(text),
  })),
});

const apply = async (config: unknown, local: Record<string, string>, secret: string) => {
  const response = await world.postJson(
    "/v1/tenant-config/apply",
    {
      config,
      files: files(local).inline,
      secretValues: [{ env: "TUMPEL_E2E_ANTHROPIC_KEY", value: secret }],
      expiryValues: [],
    },
    bearer,
  );
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.ok(!text.includes(secret));
  return ConfigPlanSchema.parse(JSON.parse(text)).changes;
};

const plan = async (config: unknown, local: Record<string, string>) => {
  const response = await world.postJson(
    "/v1/tenant-config/plan",
    {
      config,
      files: files(local).digests,
      secretValues: [],
      expiryValues: [],
    },
    bearer,
  );
  assert.equal(response.status, 200);
  return ConfigPlanSchema.parse(await response.json()).changes;
};

const enrolHost = async (): Promise<string> => {
  const minted = MintedEnrolmentTokenSchema.parse(
    await (await world.postJson("/v1/enrolment-tokens", { expiresInSeconds: 600 }, bearer)).json(),
  );
  const raw = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x ?? "";
  const enrolled = await world.postJson("/v1/hosts/enrol", {
    enrolmentToken: minted.token,
    name: "builder",
    architecture: "Amd64",
    cpuCount: 4,
    memoryBytes: 8_000_000_000,
    publicKey: Buffer.from(raw, "base64url").toString("base64"),
    supervisorVersion: "0.1.0",
  });
  assert.equal(enrolled.status, 200);
  return EnrolledHostSchema.parse(await enrolled.json()).hostId;
};

const turned = async (condition: () => boolean, what: string): Promise<void> => {
  for (let spin = 0; spin < 10_000; spin++) {
    if (condition()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail(`${what} never happened`);
};

const tenantRows = (): Record<string, unknown[]> => {
  const sql = world.tenantStorage(tenant).sql;
  const tables = sql
    .exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    )
    .toArray()
    .map((row) => String(row.name));
  const rows: Record<string, unknown[]> = {};
  for (const name of tables) rows[name] = sql.exec(`SELECT * FROM "${name}" ORDER BY rowid`).toArray();
  return rows;
};

before(async () => {
  world = await World.open({ vars: { R2_STUB_ORIGIN: "https://r2.example.test" } });
  ({ tenantId: tenant, bearer } = await world.signUp("Config", EMAIL));
});

after(() => world.close());

test("tumpel config apply makes the tenant match the file, and a second plan is empty", async () => {
  const hostId = await enrolHost();
  await world.releases.put("current.json", JSON.stringify(CLAUDE_CODE_AMD64_RELEASE));
  const config = { ...FIXTURE, hosts: [{ hostId, labels: ["gpu", "region-eu"] }] };
  const local = { "reviewer/CLAUDE.md": REVIEWER_MEMORY, "reviewer/settings.json": REVIEWER_SETTINGS };

  const applied = await apply(config, local, SECRET);
  assert.deepEqual(
    applied.map((change) => [change.action, change.resource]),
    [
      ["Create", "SecretSet"],
      ["Create", "Persona"],
      ["Delete", "Persona"],
      ["Delete", "SecretSet"],
      ["Create", "HarnessPin"],
      ["Update", "Host"],
    ],
  );
  assert.deepEqual(
    [applied[1]?.name, applied[2]?.name, applied[4]?.name, applied[5]?.name],
    ["Reviewer", "Default", "ClaudeCode", hostId],
  );

  assert.deepEqual(await plan(config, local), []);

  const rotated = await apply(config, local, `${SECRET}-rotated`);
  assert.deepEqual(
    rotated.map((change) => [change.action, change.resource, change.name]),
    [["Rewrite", "SecretSet", "prod"]],
  );

  const personas = listItems(PersonaSummarySchema).parse(await getJson("/v1/personas"));
  assert.deepEqual(
    personas.map((persona) => [persona.name, persona.harness, persona.files.map((held) => [held.path, held.digest])]),
    [
      [
        "Reviewer",
        "ClaudeCode",
        [
          [".claude/CLAUDE.md", sha256(REVIEWER_MEMORY)],
          [".claude/settings.json", sha256(REVIEWER_SETTINGS)],
        ],
      ],
    ],
  );

  const edited = await plan(config, { ...local, "reviewer/CLAUDE.md": "Review closely.\n" });
  const described = edited.map((change) => change.description).join("\n");
  assert.match(described, /files: write \.claude\/CLAUDE\.md \(\d+ bytes, sha256 [0-9a-f]{64}\)$/m);
  assert.doesNotMatch(described, /settings\.json/);
  const sets = SecretSetPageSchema.parse(await getJson("/v1/secret-sets")).items;
  assert.deepEqual(
    sets.map((set) => [set.name, set.keys.map((key) => [key.kind, key.name])]),
    [["prod", [["ApiKey", "ANTHROPIC_API_KEY"]]]],
  );
  assert.ok(!JSON.stringify(sets).includes(SECRET));
  const versions = listItems(EffectiveHarnessVersionSchema).parse(await getJson("/v1/harnesses/pins"));
  assert.deepEqual(
    versions.filter((row) => row.pinned).map((pin) => [pin.harness, pin.harnessVersion]),
    [["ClaudeCode", CLAUDE_CODE_VERSION]],
  );
  assert.deepEqual(HostSchema.parse(await getJson(`/v1/hosts/${hostId}`)).labels, ["gpu", "region-eu"]);
});

test("an apply refused at a later change writes none of the earlier ones", async () => {
  const held = await Promise.all(["/v1/personas", "/v1/secret-sets", "/v1/harnesses/pins"].map(getJson));
  const refused = await world.postJson(
    "/v1/tenant-config/apply",
    {
      config: {
        ...FIXTURE,
        personas: [{ name: "Atomic", harness: "ClaudeCode", secretSetName: "atomic", connectorNames: [], files: [] }],
        secretSets: [{ ...FIXTURE.secretSets[0], name: "atomic" }],
        harnessPins: [{ harness: "ClaudeCode", harnessVersion: "0.0.1" }],
        hosts: [],
      },
      files: [],
      secretValues: [{ env: "TUMPEL_E2E_ANTHROPIC_KEY", value: SECRET }],
      expiryValues: [],
    },
    bearer,
  );
  assert.equal(refused.status, 422);
  assert.match(ProblemSchema.parse(await refused.json()).detail, /no change was applied$/);
  const kept = await Promise.all(["/v1/personas", "/v1/secret-sets", "/v1/harnesses/pins"].map(getJson));
  assert.deepEqual(kept, held);
});

test("a persona created while an apply waits on the tenant breaks the apply's write of the same name, and the apply rolls back every earlier write", async (t) => {
  const { Tenant } = (await import(new URL("../../src/tenant.ts", import.meta.url).href)) as {
    Tenant: { prototype: Record<string, unknown> };
  };
  const inherited = Tenant.prototype.applyConfig as (...args: unknown[]) => Promise<unknown>;
  let applyWaiting = false;
  Tenant.prototype.applyConfig = async function (this: unknown, ...args: unknown[]) {
    applyWaiting = true;
    await new Promise((resolve) => setTimeout(resolve, SLOW_APPLY_MS));
    return inherited.apply(this, args);
  };
  t.after(() => {
    Tenant.prototype.applyConfig = inherited;
  });
  const [prod] = SecretSetPageSchema.parse(await getJson("/v1/secret-sets")).items.filter((set) => set.name === "prod");
  assert.ok(prod);
  const local = { "reviewer/CLAUDE.md": REVIEWER_MEMORY, "reviewer/settings.json": REVIEWER_SETTINGS };
  const applying = request(`${world.origin}/v1/tenant-config/apply`, {
    method: "POST",
    headers: { "content-type": "application/json", ...bearer },
    body: JSON.stringify({
      config: {
        ...FIXTURE,
        personas: [
          ...FIXTURE.personas,
          { name: "Race", harness: "ClaudeCode", secretSetName: "race", connectorNames: [], files: [] },
        ],
        secretSets: [...FIXTURE.secretSets, { ...FIXTURE.secretSets[0], name: "race" }],
      },
      files: files(local).inline,
      secretValues: [{ env: "TUMPEL_E2E_ANTHROPIC_KEY", value: SECRET }],
      expiryValues: [],
    }),
  });
  await turned(() => applyWaiting, "the apply reaching the tenant");
  const raced = await request(`${world.origin}/v1/personas`, {
    method: "POST",
    headers: { "content-type": "application/json", ...bearer },
    body: JSON.stringify({
      name: "Race",
      harness: "ClaudeCode",
      secretSetId: prod.secretSetId,
      connectorIds: [],
      files: [],
    }),
  });
  assert.equal(raced.status, 200, await raced.clone().text());
  const held = tenantRows();
  await world.tick(SLOW_APPLY_MS);
  const refused = await applying;
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.match(ProblemSchema.parse(await refused.json()).detail, /nothing was changed$/);
  assert.deepEqual(tenantRows(), held);
});

test("a taken name, a repeated member, two credentials for one provider and deleting a set in use are refused with 409 Conflict, and a persona on a set without a key its harness reads or an OpenRouter key on an Anthropic member with 422", async () => {
  const key = { kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: SECRET };
  const created = await world.postJson("/v1/secret-sets", { name: "twin", secrets: [key] }, bearer);
  assert.equal(created.status, 200);
  const { secretSetId } = SecretSetSchema.parse(await created.json());
  const openRouterKey = "sk-or-v1-e2e-never-printed";
  const misfiled = await send("PUT", `/v1/secret-sets/${secretSetId}/members`, { ...key, value: openRouterKey });
  assert.equal(misfiled.status, 422);
  const mismatch = await misfiled.text();
  assert.match(ProblemSchema.parse(JSON.parse(mismatch)).detail, /Anthropic, whose keys start with sk-ant-/);
  assert.ok(!mismatch.includes(openRouterKey));
  const taken = await world.postJson("/v1/secret-sets", { name: "twin", secrets: [key] }, bearer);
  assert.equal(taken.status, 409);
  assert.equal(ProblemSchema.parse(await taken.json()).code, "Conflict");
  const repeated = await world.postJson("/v1/secret-sets", { name: "repeated", secrets: [key, key] }, bearer);
  assert.equal(repeated.status, 409);
  assert.equal(ProblemSchema.parse(await repeated.json()).title, "Repeated member");
  const token = { ...key, kind: "SubscriptionToken", name: "CLAUDE_TOKEN", expiresAt: "2026-12-01T00:00:00+01:00" };
  const doubled = await world.postJson("/v1/secret-sets", { name: "doubled", secrets: [key, token] }, bearer);
  assert.equal(doubled.status, 409);
  assert.equal(ProblemSchema.parse(await doubled.json()).title, "Two credentials for one provider");
  const sets = SecretSetPageSchema.parse(await getJson("/v1/secret-sets")).items;
  assert.ok(!sets.some((set) => set.name === "repeated" || set.name === "doubled"));

  const persona = { name: "Twin", harness: "ClaudeCode", secretSetId, connectorIds: [], files: [] };
  assert.equal((await world.postJson("/v1/personas", persona, bearer)).status, 200);
  const twin = await world.postJson("/v1/personas", persona, bearer);
  assert.equal(twin.status, 409);
  assert.equal(ProblemSchema.parse(await twin.json()).code, "Conflict");
  const unknown = await world.postJson(
    "/v1/personas",
    { ...persona, name: "Lost", secretSetId: "no-such-set", connectorIds: [] },
    bearer,
  );
  assert.equal(unknown.status, 422);
  const keyless = await world.postJson("/v1/personas", { ...persona, name: "Keyless", harness: "Codex" }, bearer);
  assert.equal(keyless.status, 200);

  const inUse = await world.request(`/v1/secret-sets/${secretSetId}`, { method: "DELETE", headers: bearer });
  assert.equal(inUse.status, 409);
  assert.match(ProblemSchema.parse(await inUse.json()).detail, /Twin/);
});

test("a persona file at a path its harness does not read is refused, a stored file must be in the store, and a read returns every file's bytes", async () => {
  const [set] = SecretSetPageSchema.parse(await getJson("/v1/secret-sets")).items;
  assert.ok(set);
  const content = Buffer.from("{}").toString("base64");
  const base = { name: "Files", harness: "ClaudeCode", secretSetId: set.secretSetId, connectorIds: [] };
  const misplaced = await world.postJson(
    "/v1/personas",
    { ...base, files: [{ source: "Inline", mediaType: "text/plain", path: ".bashrc", content }] },
    bearer,
  );
  assert.equal(misplaced.status, 422);
  assert.match(ProblemSchema.parse(await misplaced.json()).detail, /\.bashrc.*accepts \.claude\/settings\.json/);

  const created = await world.postJson(
    "/v1/personas",
    { ...base, files: [{ source: "Inline", mediaType: "text/plain", path: ".claude/settings.json", content }] },
    bearer,
  );
  assert.equal(created.status, 200);
  const persona = PersonaSchema.parse(await created.json());
  const [held] = persona.files;
  assert.ok(held);
  assert.equal(held.digest, sha256("{}"));
  const put = (files: unknown[]) => send("PUT", `/v1/personas/${persona.personaId}`, { ...base, files });
  const kept = await put([
    {
      source: "Stored",
      mediaType: "text/plain",
      path: ".claude/CLAUDE.md",
      digest: held.digest,
      sizeBytes: held.sizeBytes,
    },
  ]);
  assert.equal(kept.status, 200);
  assert.deepEqual(
    PersonaSchema.parse(await kept.json()).files.map((file) => [file.path, file.digest]),
    [[".claude/CLAUDE.md", held.digest]],
  );
  const missing = await put([
    { source: "Stored", mediaType: "text/plain", path: ".claude/CLAUDE.md", digest: "f".repeat(64), sizeBytes: 2 },
  ]);
  assert.equal(missing.status, 422);
  assert.equal(ProblemSchema.parse(await missing.json()).title, "Persona file not uploaded");

  const large = Buffer.alloc(PersonaFileLimit.InlineFileBytes + 1, "l");
  const largeDigest = sha256(large);
  await world.store.put(`${tenant}/persona-files/${largeDigest}`, large);
  const both = await put([
    {
      source: "Inline",
      mediaType: "text/plain",
      path: ".claude/CLAUDE.md",
      content: Buffer.from(REVIEWER_MEMORY).toString("base64"),
    },
    {
      source: "Stored",
      mediaType: "text/plain",
      path: ".claude/settings.json",
      digest: largeDigest,
      sizeBytes: large.byteLength,
    },
  ]);
  assert.equal(both.status, 200);
  const [memory, settings] = PersonaSchema.parse(await getJson(`/v1/personas/${persona.personaId}`)).files;
  assert.ok(memory?.source === "Inline");
  assert.equal(memory.content, Buffer.from(REVIEWER_MEMORY).toString("base64"));
  assert.ok(settings?.source === "Stored");
  const download = new URL(settings.downloadUrl);
  assert.equal(download.searchParams.get("X-Tumpel-Method"), "GET");
  const blob = await world.store.get(decodeURIComponent(download.pathname).replace(/^\/[^/]+\//, ""));
  assert.ok(blob);
  assert.equal(sha256(Buffer.from(await blob.arrayBuffer())), settings.digest);
});

test("tumpel persona get output without its server fields creates a copy with the same files, and persona list names each file's digest", async () => {
  const [set] = SecretSetPageSchema.parse(await getJson("/v1/secret-sets")).items;
  assert.ok(set);
  const large = Buffer.alloc(PersonaFileLimit.InlineFileBytes + 1, "l");
  const largeDigest = sha256(large);
  await world.store.put(`${tenant}/persona-files/${largeDigest}`, large);
  const created = await world.postJson(
    "/v1/personas",
    {
      name: "Original",
      harness: "ClaudeCode",
      secretSetId: set.secretSetId,
      connectorIds: [],
      files: [
        {
          source: "Inline",
          mediaType: "text/plain",
          path: ".claude/CLAUDE.md",
          content: Buffer.from(REVIEWER_MEMORY).toString("base64"),
        },
        {
          source: "Stored",
          mediaType: "text/plain",
          path: ".claude/settings.json",
          digest: largeDigest,
          sizeBytes: large.byteLength,
        },
      ],
    },
    bearer,
  );
  assert.equal(created.status, 200);
  const { personaId } = PersonaSchema.parse(await created.json());

  const original = PersonaSchema.parse(await getJson(`/v1/personas/${personaId}`));
  const [memory] = original.files;
  assert.ok(memory?.source === "Inline");
  assert.equal(Buffer.from(memory.content, "base64").toString(), REVIEWER_MEMORY);

  const { personaId: _id, tenantId: _tenant, createdAt: _created, updatedAt: _updated, ...written } = original;
  const copy = {
    ...written,
    name: "Copy",
    files: written.files.map((file) =>
      file.source === "Inline"
        ? { source: file.source, path: file.path, mediaType: file.mediaType, content: file.content }
        : {
            source: file.source,
            path: file.path,
            mediaType: file.mediaType,
            digest: file.digest,
            sizeBytes: file.sizeBytes,
          },
    ),
  };
  const copied = await world.postJson("/v1/personas", copy, bearer);
  assert.equal(copied.status, 200);
  assert.deepEqual(
    PersonaSchema.parse(await copied.json()).files.map((file) => [file.source, file.path, file.digest]),
    [
      ["Inline", ".claude/CLAUDE.md", sha256(REVIEWER_MEMORY)],
      ["Stored", ".claude/settings.json", largeDigest],
    ],
  );

  const [listedMemory] =
    listItems(PersonaSummarySchema)
      .parse(await getJson("/v1/personas"))
      .find((persona) => persona.personaId === personaId)?.files ?? [];
  const { content: _content, ...memorySummary } = memory;
  assert.deepEqual(listedMemory, memorySummary);
});

test("secret-set set-member writes one member from stdin and keeps the rest, and remove-member drops one", async () => {
  const created = await world.postJson("/v1/secret-sets", { name: "piped", secrets: [] }, bearer);
  assert.equal(created.status, 200, await created.clone().text());
  const { secretSetId } = SecretSetSchema.parse(await created.json());

  const keyed = await send("PUT", `/v1/secret-sets/${secretSetId}/members`, {
    kind: "ApiKey",
    name: "ANTHROPIC_API_KEY",
    provider: "Anthropic",
    value: SECRET,
  });
  assert.equal(keyed.status, 200);
  const both = await send("PUT", `/v1/secret-sets/${secretSetId}/members`, {
    kind: "Variable",
    name: "DEPLOY_TOKEN",
    value: SECRET,
  });
  assert.equal(both.status, 200);
  const keyedText = await keyed.text();
  const bothText = await both.text();
  assert.ok(!`${keyedText}${bothText}`.includes(SECRET));
  assert.deepEqual(
    SecretSetSchema.parse(JSON.parse(bothText)).keys.map((member) => [member.kind, member.name]),
    [
      ["ApiKey", "ANTHROPIC_API_KEY"],
      ["Variable", "DEPLOY_TOKEN"],
    ],
  );

  const base = {
    name: "Piped",
    harness: "ClaudeCode",
    secretSetId,
    connectorIds: [],
    files: [
      {
        source: "Inline",
        mediaType: "text/plain",
        path: ".claude/CLAUDE.md",
        content: Buffer.from(REVIEWER_MEMORY).toString("base64"),
      },
    ],
  };
  const persona = await world.postJson("/v1/personas", base, bearer);
  assert.equal(persona.status, 200);
  const { personaId } = PersonaSchema.parse(await persona.json());
  const renamed = await send("PUT", `/v1/personas/${personaId}`, { ...base, name: "Piped again" });
  assert.equal(renamed.status, 200);
  const kept = PersonaSchema.parse(await renamed.json());
  assert.deepEqual(
    [kept.name, kept.secretSetId, kept.files.map((held) => [held.path, held.digest])],
    ["Piped again", secretSetId, [[".claude/CLAUDE.md", sha256(REVIEWER_MEMORY)]]],
  );

  const removed = await world.request(`/v1/secret-sets/${secretSetId}/members/ANTHROPIC_API_KEY`, {
    method: "DELETE",
    headers: bearer,
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(
    SecretSetSchema.parse(await removed.json()).keys.map((member) => member.name),
    ["DEPLOY_TOKEN"],
  );
  const missing = await world.request(`/v1/secret-sets/${secretSetId}/members/ANTHROPIC_API_KEY`, {
    method: "DELETE",
    headers: bearer,
  });
  assert.equal(missing.status, 404);
  assert.match(ProblemSchema.parse(await missing.json()).detail, /no member ANTHROPIC_API_KEY/);
});

test("config applies several sets and a legacy file cannot collapse the list", async () => {
  const local = { "reviewer/CLAUDE.md": REVIEWER_MEMORY, "reviewer/settings.json": REVIEWER_SETTINGS };
  const existing = FIXTURE.personas[0];
  assert.ok(existing);
  const { secretSetName, ...persona } = existing;
  const config = {
    ...FIXTURE,
    personas: [{ ...persona, secretSetNames: ["extras", secretSetName] }],
    secretSets: [...FIXTURE.secretSets, { name: "extras", secrets: [] }],
  };
  await apply(config, local, SECRET);
  assert.deepEqual(await plan(config, local), []);
  const [stored] = listItems(PersonaSummarySchema).parse(await getJson("/v1/personas"));
  assert.ok(stored);
  const sets = SecretSetPageSchema.parse(await getJson("/v1/secret-sets")).items;
  assert.deepEqual(
    stored.secretSetIds,
    ["extras", "prod"].map((name) => sets.find((set) => set.name === name)?.secretSetId),
  );

  const legacy = { config: { ...config, personas: [existing] }, secretValues: [], expiryValues: [] };
  const planned = await world.postJson("/v1/tenant-config/plan", { ...legacy, files: files(local).digests }, bearer);
  assert.equal(planned.status, 422);
  const refused = await world.postJson("/v1/tenant-config/apply", { ...legacy, files: files(local).inline }, bearer);
  assert.equal(refused.status, 409);
  const problem = ProblemSchema.parse(await refused.json());
  assert.equal(problem.code, "Conflict");
  assert.match(problem.detail, /Reviewer.*extras, prod/);
  assert.match(problem.fix, /secretSetNames/);
  const patched = await send("PATCH", `/v1/personas/${stored.personaId}`, { secretSetId: stored.secretSetId });
  assert.equal(patched.status, 409);
  assert.equal(ProblemSchema.parse(await patched.json()).detail, problem.detail);
  assert.ok(ProblemSchema.parse(await planned.json()).detail.includes(problem.detail));
  assert.deepEqual(
    listItems(PersonaSummarySchema).parse(await getJson("/v1/personas"))[0]?.secretSetIds,
    stored.secretSetIds,
  );
});

test("config apply writes a persona's maxIdleSeconds, writes 0 when the config drops it, and each fresh plan is empty", async () => {
  const local = { "reviewer/CLAUDE.md": REVIEWER_MEMORY, "reviewer/settings.json": REVIEWER_SETTINGS };
  const [fixture] = FIXTURE.personas;
  assert.ok(fixture);
  const { secretSetName, ...reviewer } = fixture;
  const unlimited = { ...FIXTURE, personas: [{ ...reviewer, secretSetNames: [secretSetName] }] };
  const limited = { ...FIXTURE, personas: [{ ...reviewer, secretSetNames: [secretSetName], maxIdleSeconds: 600 }] };
  await apply(limited, local, SECRET);
  assert.deepEqual(await plan(limited, local), []);
  const read = async () => listItems(PersonaSummarySchema).parse(await getJson("/v1/personas"))[0]?.maxIdleSeconds;
  assert.equal(await read(), 600);
  await apply(unlimited, local, SECRET);
  assert.deepEqual(await plan(unlimited, local), []);
  assert.equal(await read(), 0);
});

test("config apply creates an arbiter on a set the same apply creates, then deletes both in one apply", async () => {
  const local = { "reviewer/CLAUDE.md": REVIEWER_MEMORY, "reviewer/settings.json": REVIEWER_SETTINGS };
  const [fixture] = FIXTURE.personas;
  assert.ok(fixture);
  const { secretSetName, ...reviewer } = fixture;
  const kept = { ...FIXTURE, personas: [{ ...reviewer, secretSetNames: [secretSetName] }] };
  const judged = {
    ...kept,
    secretSets: [...kept.secretSets, { name: "judges", secrets: [] }],
    arbiters: [{ name: "judge", provider: "OpenRouter", model: "typesafe/jev-1.14", secretSetName: "judges" }],
  };
  await apply(kept, local, SECRET);
  const changed = async (config: unknown) =>
    (await apply(config, local, SECRET))
      .filter((change) => change.action !== "Rewrite")
      .map((change) => [change.action, change.resource, change.name]);
  assert.deepEqual(await changed(judged), [
    ["Create", "SecretSet", "judges"],
    ["Create", "Arbiter", "judge"],
  ]);
  assert.deepEqual(await plan(judged, local), []);
  const sets = SecretSetPageSchema.parse(await getJson("/v1/secret-sets")).items;
  const [arbiter] = listItems(ArbiterSchema).parse(await getJson("/v1/arbiters"));
  assert.equal(arbiter?.secretSetId, sets.find((set) => set.name === "judges")?.secretSetId);

  assert.deepEqual(await changed({ ...kept, arbiters: [] }), [
    ["Delete", "Arbiter", "judge"],
    ["Delete", "SecretSet", "judges"],
  ]);
  assert.deepEqual(await getJson("/v1/arbiters"), { items: [], nextCursor: null });
});

test("config apply creates a crew with the persona it names in one apply, and deletes both together", async () => {
  const local = { "reviewer/CLAUDE.md": REVIEWER_MEMORY, "reviewer/settings.json": REVIEWER_SETTINGS };
  const [prod] = SecretSetPageSchema.parse(await getJson("/v1/secret-sets")).items;
  assert.ok(prod);
  const made = await send("POST", "/v1/arbiters", {
    name: "judge",
    provider: "OpenRouter",
    model: "typesafe/jev-1.14",
    secretSetId: prod.secretSetId,
  });
  assert.equal(made.status, 200, await made.clone().text());
  const { arbiterId } = ArbiterSchema.parse(await made.json());
  const [reviewer] = FIXTURE.personas;
  assert.ok(reviewer);
  const fixer = { ...reviewer, name: "Fixer", files: [] };
  const crew = {
    name: "web",
    foremanPersonaName: "Reviewer",
    members: [{ personaName: "Fixer", model: "claude-test", description: "Small UI fixes" }],
    picker: { kind: "Arbiter", arbiterName: "judge" },
  };
  const config = { ...FIXTURE, personas: [reviewer, fixer], crews: [crew] };
  const created = await apply(config, local, SECRET);
  assert.deepEqual(
    created
      .filter((change) => change.resource !== "SecretSet")
      .map((change) => [change.action, change.resource, change.name]),
    [
      ["Create", "Persona", "Fixer"],
      ["Create", "Crew", "web"],
    ],
  );
  assert.deepEqual(await plan(config, local), []);
  const personas = listItems(PersonaSummarySchema).parse(await getJson("/v1/personas"));
  const id = (name: string) => personas.find((persona) => persona.name === name)?.personaId;
  assert.deepEqual(
    listItems(CrewSchema)
      .parse(await getJson("/v1/crews"))
      .map(({ name, foremanPersonaId, members, picker }) => [name, foremanPersonaId, members, picker]),
    [
      [
        "web",
        id("Reviewer"),
        [{ personaId: id("Fixer"), model: "claude-test", description: "Small UI fixes" }],
        { kind: "Arbiter", arbiterId },
      ],
    ],
  );
  const dropped = await apply({ ...FIXTURE, crews: [] }, local, SECRET);
  assert.deepEqual(
    dropped
      .filter((change) => change.resource !== "SecretSet")
      .map((change) => [change.action, change.resource, change.name]),
    [
      ["Delete", "Crew", "web"],
      ["Delete", "Persona", "Fixer"],
    ],
  );
  assert.deepEqual(await getJson("/v1/crews"), { items: [], nextCursor: null });
});

test("config apply creates an arbiter and the crew it picks in one apply, and refuses to drop an arbiter a crew still picks", async () => {
  const local = { "reviewer/CLAUDE.md": REVIEWER_MEMORY, "reviewer/settings.json": REVIEWER_SETTINGS };
  const crew = {
    name: "review",
    foremanPersonaName: "Reviewer",
    members: [{ personaName: "Reviewer", model: "claude-test", description: "Reviews" }],
    picker: { kind: "Arbiter", arbiterName: "referee" },
  };
  const arbiter = { name: "referee", provider: "OpenRouter", model: "typesafe/jev-1.14", secretSetName: "prod" };
  const config = { ...FIXTURE, arbiters: [arbiter], crews: [crew] };
  const created = (await apply(config, local, SECRET)).map(
    (change) => `${change.action} ${change.resource} ${change.name}`,
  );
  assert.ok(created.includes("Create Arbiter referee"), created.join("; "));
  assert.ok(created.indexOf("Create Arbiter referee") < created.indexOf("Create Crew review"), created.join("; "));
  assert.deepEqual(await plan(config, local), []);

  for (const dropped of [
    { ...FIXTURE, arbiters: [] },
    { ...FIXTURE, arbiters: [], crews: [crew] },
  ]) {
    const body = { config: dropped, secretValues: [], expiryValues: [] };
    const planned = await world.postJson("/v1/tenant-config/plan", { ...body, files: files(local).digests }, bearer);
    assert.equal(planned.status, 422);
    assert.match(ProblemSchema.parse(await planned.json()).detail, /crew "review" names arbiter "referee"/);
    const refused = await world.postJson("/v1/tenant-config/apply", { ...body, files: files(local).inline }, bearer);
    assert.equal(refused.status, 422);
    assert.match(ProblemSchema.parse(await refused.json()).detail, /crew "review" names arbiter "referee"/);
  }
  const arbiters = listItems(ArbiterSchema).parse(await getJson("/v1/arbiters"));
  assert.ok(arbiters.some(({ name }) => name === "referee"));

  assert.deepEqual(
    (await apply({ ...FIXTURE, arbiters: [], crews: [] }, local, SECRET))
      .filter((change) => change.resource === "Crew" || change.name === "referee")
      .map((change) => [change.action, change.resource, change.name]),
    [
      ["Delete", "Crew", "review"],
      ["Delete", "Arbiter", "referee"],
    ],
  );
});

test("a crew created while an apply waits keeps its picker and aborts the arbiter delete", async (t) => {
  const local = { "reviewer/CLAUDE.md": REVIEWER_MEMORY, "reviewer/settings.json": REVIEWER_SETTINGS };
  const arbiter = { name: "judge", provider: "OpenRouter", model: "typesafe/jev-1.14", secretSetName: "prod" };
  const crew = {
    name: "review",
    foremanPersonaName: "Reviewer",
    members: [{ personaName: "Reviewer", model: "claude-test", description: "Reviews" }],
    picker: { kind: "Arbiter", arbiterName: "judge" },
  };
  await apply({ ...FIXTURE, arbiters: [arbiter], crews: [] }, local, SECRET);
  const held = world.holdTenantCall("applyConfig");
  t.after(() => held.release());
  const applying = request(`${world.origin}/v1/tenant-config/apply`, {
    method: "POST",
    headers: { "content-type": "application/json", ...bearer },
    body: JSON.stringify({
      config: { ...FIXTURE, arbiters: [] },
      files: files(local).inline,
      secretValues: [],
      expiryValues: [],
    }),
  });
  await held.reached;
  const created = await request(`${world.origin}/v1/tenant-config/apply`, {
    method: "POST",
    headers: { "content-type": "application/json", ...bearer },
    body: JSON.stringify({
      config: { ...FIXTURE, arbiters: [arbiter], crews: [crew] },
      files: files(local).inline,
      secretValues: [{ env: "TUMPEL_E2E_ANTHROPIC_KEY", value: SECRET }],
      expiryValues: [],
    }),
  });
  assert.equal(created.status, 200, await created.text());
  held.release();
  const refused = await applying;
  assert.equal(refused.status, 409, await refused.clone().text());
  const problem = ProblemSchema.parse(await refused.json());
  assert.match(problem.detail, /crew review/);
  assert.match(problem.detail, /nothing was changed$/);
  assert.ok(
    listItems(ArbiterSchema)
      .parse(await getJson("/v1/arbiters"))
      .some(({ name }) => name === "judge"),
  );
  assert.deepEqual(
    listItems(CrewSchema)
      .parse(await getJson("/v1/crews"))
      .map(({ name }) => name),
    ["review"],
  );
  await apply({ ...FIXTURE, arbiters: [], crews: [] }, local, SECRET);
});

test("a concurrent apply cannot mix a new crew with an older persona read", async (t) => {
  const local = { "reviewer/CLAUDE.md": REVIEWER_MEMORY, "reviewer/settings.json": REVIEWER_SETTINGS };
  const raced = { name: "Raced", harness: "ClaudeCode", secretSetName: "prod", connectorNames: [], files: [] };
  const crew = {
    name: "raced",
    foremanPersonaName: "Reviewer",
    members: [{ personaName: "Raced", model: "claude-test", description: "Concurrent work" }],
    picker: { kind: "Foreman" },
  };
  const config = { ...FIXTURE, personas: [...FIXTURE.personas, raced] };
  const held = world.holdTenantCall("listConnectors");
  t.after(() => held.release());
  const applying = request(`${world.origin}/v1/tenant-config/apply`, {
    method: "POST",
    headers: { "content-type": "application/json", ...bearer },
    body: JSON.stringify({
      config,
      files: files(local).inline,
      secretValues: [],
      expiryValues: [],
    }),
  });
  await held.reached;
  const created = await request(`${world.origin}/v1/tenant-config/apply`, {
    method: "POST",
    headers: { "content-type": "application/json", ...bearer },
    body: JSON.stringify({
      config: { ...config, crews: [crew] },
      files: files(local).inline,
      secretValues: [{ env: "TUMPEL_E2E_ANTHROPIC_KEY", value: SECRET }],
      expiryValues: [],
    }),
  });
  assert.equal(created.status, 200, await created.text());
  held.release();
  const applied = await applying;
  assert.equal(applied.status, 409, await applied.clone().text());
  assert.equal(ProblemSchema.parse(await applied.json()).code, "Conflict");
  assert.deepEqual(await plan(config, local), []);
  await apply({ ...FIXTURE, crews: [] }, local, SECRET);
});
