import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { type TestContext, test } from "node:test";
import {
  BoxDiskLimit,
  BoxMemoryLimit,
  ConnectorSchema,
  PersonaFileUploadSchema,
  PersonaSchema,
  ProblemSchema,
  SecretSetSchema,
} from "@tumpel/schemas";
import { CODEX_VERSION, HARNESS_CATALOG } from "../../src/harness-catalog.ts";
import { RELEASE_CACHE_MS } from "../../src/releases.ts";
import { RESOURCE, SERVER, served } from "../oauth-provider.ts";
import { CLAUDE_CODE_AMD64_RELEASE } from "../release-fixture.ts";
import { installApp } from "./harness/github.ts";
import { openSocket, request } from "./harness/server.ts";
import type { Host, TurnOffer } from "./harness/world.ts";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";
import { mcpPersona } from "./signal-fixtures.ts";
import { claimedForeman, tool } from "./trigger-fixtures.ts";

const REFUSED = /refuses calls from inside a tumpel session/;
const GIVE_UP_MS = 5_000;
const { setTimeout: realSetTimeout } = globalThis;
const pushKeys = () => {
  const key = createECDH("prime256v1");
  return { p256dh: key.generateKeys().toString("base64url"), auth: randomBytes(16).toString("base64url") };
};

const PROVIDER = served({
  "https://mcp.example.com/.well-known/oauth-protected-resource/mcp": RESOURCE,
  "https://auth.example.com/.well-known/oauth-authorization-server": { status: 200, body: SERVER },
  "https://auth.example.com/register": { status: 201, body: { client_id: "tumpel-client" } },
});

const atProvider = (t: TestContext): void => {
  const outbound = globalThis.fetch.bind(globalThis);
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    return url.startsWith("https://mcp.example.com/") || url.startsWith("https://auth.example.com/")
      ? PROVIDER(url, init ?? {})
      : outbound(input, init);
  });
};

const holdTenant = (t: TestContext, world: World, skip: number) => {
  const operations = world.tenantOperations();
  const handler = operations.getTurn;
  assert.ok(handler, "the tenant serves no getTurn");
  const original = handler.bind(operations);
  let reached = (): void => undefined;
  const arrived = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let open = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let seen = 0;
  t.mock.method(operations, "getTurn", async (input: never) => {
    if (seen++ === skip) {
      reached();
      await gate;
    }
    return original(input);
  });
  t.after(() => open());
  return { arrived, open };
};

const endTurn = async (world: World, host: Host, offer: TurnOffer): Promise<void> => {
  host.send({
    type: "TurnFailed",
    turnId: offer.turnId,
    reason: "HarnessExited",
    detail: "the harness exited",
    failedAt: new Date().toISOString(),
  });
  const deadline = performance.now() + GIVE_UP_MS;
  const stateOf = () => world.tenantSql().exec("SELECT state FROM turns WHERE turn_id = ?", offer.turnId).one().state;
  while (stateOf() === "Running") {
    assert.ok(performance.now() < deadline, `turn ${offer.turnId} never left Running`);
    await world.runtime.settle();
    await new Promise((resolve) => realSetTimeout(resolve, 10));
  }
};

const inlineFile = (text: string) => ({
  source: "Inline",
  path: ".claude/CLAUDE.md",
  content: Buffer.from(text).toString("base64"),
});

type Row = { method: string; path: string | (() => Promise<string>); body?: unknown; person: number };

test("a turn token is refused 403 on every person-only operation over REST, and the same valid request from a person succeeds", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  atProvider(t);
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const { token } = await claimedForeman(world, host, personaId);
  const owner = (method: string, path: string, body?: unknown) =>
    world.fetch(world.owner, method, path, body === undefined ? undefined : JSON.stringify(body));
  const idOf = async (response: Response, read: (body: Record<string, unknown>) => unknown): Promise<string> => {
    assert.equal(response.status, 200, await response.clone().text());
    return String(read(await response.json()));
  };
  const minted = await idOf(await owner("POST", "/v1/enrolment-tokens", { expiresInSeconds: 3600 }), (body) =>
    Reflect.get(body.enrolmentToken as object, "enrolmentTokenId"),
  );
  const invited = await idOf(
    await owner("POST", "/v1/invitations", { email: "later@example.com", role: "Member" }),
    (body) => Reflect.get(body.invitation as object, "invitationId"),
  );
  const set = await idOf(
    await owner("POST", "/v1/secret-sets", { name: "crew", secrets: [] }),
    (body) => body.secretSetId,
  );
  const keyed = await idOf(
    await owner("POST", "/v1/secret-sets", {
      name: "keyed",
      secrets: [{ kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: "sk-ant-keyed" }],
    }),
    (body) => body.secretSetId,
  );
  const created = await owner("POST", "/v1/static-connectors", {
    name: "docs",
    url: "https://mcp.example.com/mcp",
    token: "t0",
  });
  assert.equal(created.status, 200, await created.clone().text());
  const { connectorId: connector } = await created.json();
  const current = async (id: string = connector): Promise<string> =>
    String((await (await owner("GET", `/v1/connectors/${id}`)).json()).updatedAt);
  const signing = await idOf(
    await owner("POST", "/v1/secret-sets", { name: "signing", secrets: [] }),
    (body) => body.secretSetId,
  );
  const setup = await idOf(
    await owner("POST", "/v1/claude-setups", { secretSetId: signing }),
    (body) => body.claudeSetupId,
  );
  assert.equal((await host.next("ClaudeSetupBoxOffer")).claudeSetupId, setup);
  host.send({
    type: "ClaudeSetupBoxUrl",
    claudeSetupId: setup,
    signInUrl: "https://claude.ai/oauth/authorize?state=policy",
  });
  await world.settle();
  const code = JSON.stringify({ code: "policy-code" });
  assert.equal((await world.fetch(token, "POST", `/v1/claude-setups/${setup}/code`, code)).status, 403);
  const coded = await world.fetch(world.owner, "POST", `/v1/claude-setups/${setup}/code`, code);
  assert.equal(coded.status, 200, await coded.clone().text());
  const linear = await idOf(
    await owner("POST", "/v1/oauth-connectors", { name: "tracker", url: "https://mcp.example.com/mcp" }),
    (body) => body.connectorId,
  );
  const authorization = await idOf(
    await owner("POST", "/v1/openrouter-connection/authorize", { secretSetId: signing }),
    (body) => body.openRouterAuthorizationId,
  );
  const joined = await owner("POST", "/v1/invitations", { email: "member@example.com", role: "Member" });
  const acceptUrl = new URL((await joined.json()).acceptUrl);
  const accepted = await world.postJson(
    "/v1/invitations/accept",
    { token: acceptUrl.searchParams.get("token") },
    world.browser("member@example.com"),
  );
  assert.equal(accepted.status, 200, await accepted.clone().text());
  const member = (await accepted.json()).principal.principalId;
  await world.device(TENANT_ID, `${PRINCIPAL_ID}@scenario.test`);
  const devices = await (await owner("GET", "/v1/devices")).json();
  const device = devices.find((each: { name: string }) => each.name !== "scenario").deviceId;
  await installApp(world.db, TENANT_ID, "prebuilt");
  world.db.sql.exec(
    "INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)",
    "client-1",
    "a connector",
    JSON.stringify(["https://claude.ai/api/mcp/auth_callback"]),
    Date.now(),
  );
  world.db.sql.exec(
    "INSERT INTO oauth_tokens (token_sha256, grant_id, client_id, tenant_id, principal_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    "f".repeat(64),
    "grant-1",
    "client-1",
    TENANT_ID,
    PRINCIPAL_ID,
    "refresh",
    Date.now(),
    Date.now() + 3_600_000,
  );
  const [template] = await (await owner("GET", "/v1/prebuild-templates")).json();
  const archived = await world.startSession({ prompt: "short work", tags: [] });
  const done = host.takeOffer();
  await host.claims(done);
  await host.finishes(done);
  assert.equal((await owner("POST", `/v1/sessions/${archived.sessionId}/archive`)).status, 200);
  const spare = await world.hostOnline("host-2");

  const rows: Row[] = [
    { method: "POST", path: "/v1/enrolment-tokens", body: { expiresInSeconds: 3600 }, person: 200 },
    { method: "DELETE", path: `/v1/enrolment-tokens/${minted}`, person: 204 },
    { method: "POST", path: "/v1/invitations", body: { email: "crew@example.com", role: "Member" }, person: 200 },
    { method: "DELETE", path: `/v1/invitations/${invited}`, person: 204 },
    { method: "DELETE", path: `/v1/members/${member}`, person: 204 },
    { method: "DELETE", path: `/v1/devices/${device}`, person: 204 },
    {
      method: "POST",
      path: "/v1/push-subscriptions",
      body: { endpoint: "https://push.example.com/send/1", events: ["TurnCompleted"], keys: pushKeys() },
      person: 200,
    },
    {
      method: "POST",
      path: "/v1/webhook-endpoints",
      body: { url: "https://hooks.example.com/tumpel", events: ["TurnCompleted"] },
      person: 200,
    },
    { method: "POST", path: "/v1/github-connection/start", body: {}, person: 200 },
    {
      method: "POST",
      path: "/v1/prebuilds",
      body: { repository: "https://github.com/prebuilt/app", personaId },
      person: 200,
    },
    {
      method: "POST",
      path: "/v1/prebuild-templates/pull-request",
      body: {
        repository: "https://github.com/prebuilt/bare",
        prebuildTemplateId: template.prebuildTemplateId,
        prebuildTemplateVersion: template.versions[0].prebuildTemplateVersion,
        replace: false,
      },
      person: 200,
    },
    { method: "DELETE", path: "/v1/github-connection/installations/77", person: 204 },
    {
      method: "POST",
      path: "/v1/oauth-connectors",
      body: { name: "linear", url: "https://mcp.linear.example/mcp" },
      person: 200,
    },
    { method: "PUT", path: "/v1/limits", body: { reset: true }, person: 200 },
    {
      method: "PUT",
      path: "/v1/harnesses/pins",
      body: {
        harness: "ClaudeCode",
        harnessVersion: HARNESS_CATALOG.find((entry) => entry.harness === "ClaudeCode")?.harnessVersion,
      },
      person: 200,
    },
    { method: "DELETE", path: "/v1/harnesses/pins/ClaudeCode", person: 204 },
    { method: "PATCH", path: `/v1/hosts/${spare.hostId}`, body: { name: "spare" }, person: 200 },
    { method: "PUT", path: `/v1/hosts/${spare.hostId}/labels`, body: { labels: [] }, person: 200 },
    { method: "PATCH", path: `/v1/hosts/${spare.hostId}/labels`, body: { add: [] }, person: 200 },
    {
      method: "PUT",
      path: async () => `/v1/connectors/${connector}?updatedAt=${await current()}`,
      body: { name: "docs-2" },
      person: 200,
    },
    {
      method: "PUT",
      path: async () => `/v1/static-connectors/${connector}/token?updatedAt=${await current()}`,
      body: { value: "t1" },
      person: 200,
    },
    {
      method: "DELETE",
      path: async () => `/v1/connectors/${connector}/credential?updatedAt=${await current()}`,
      person: 200,
    },
    {
      method: "POST",
      path: "/v1/static-connectors",
      body: { name: "docs-3", url: "https://mcp.example.com/mcp", token: "t2" },
      person: 200,
    },
    { method: "DELETE", path: async () => `/v1/connectors/${connector}?updatedAt=${await current()}`, person: 204 },
    { method: "POST", path: "/v1/claude-setups", body: { secretSetId: set }, person: 200 },
    { method: "GET", path: `/v1/claude-setups?secretSetId=${signing}`, person: 200 },
    { method: "GET", path: `/v1/claude-setups/${setup}`, person: 200 },
    {
      method: "POST",
      path: async () => `/v1/oauth-connectors/${linear}/authorize?updatedAt=${await current(linear)}`,
      body: {},
      person: 200,
    },
    { method: "DELETE", path: "/v1/oauth-grants/grant-1", person: 204 },
    { method: "GET", path: `/v1/openrouter-connection/authorizations/${authorization}`, person: 200 },
    { method: "POST", path: "/v1/openrouter-connection/authorize", body: { secretSetId: set }, person: 200 },
    { method: "POST", path: "/v1/secret-sets", body: { name: "more", secrets: [] }, person: 200 },
    {
      method: "PUT",
      path: `/v1/secret-sets/${set}/members`,
      body: { kind: "Variable", name: "TOKEN", value: "v" },
      person: 200,
    },
    { method: "DELETE", path: `/v1/secret-sets/${set}/members/TOKEN`, person: 200 },
    { method: "PATCH", path: `/v1/secret-sets/${set}`, body: { name: "crew-2" }, person: 200 },
    { method: "PUT", path: `/v1/secret-sets/${set}`, body: { name: "crew-3", secrets: [] }, person: 200 },
    {
      method: "POST",
      path: "/v1/personas",
      body: { name: "Crew", harness: "ClaudeCode", secretSetId: keyed, connectorIds: [] },
      person: 200,
    },
    { method: "PATCH", path: `/v1/personas/${personaId}`, body: { secretSetId: keyed }, person: 200 },
    { method: "DELETE", path: `/v1/secret-sets/${set}`, person: 204 },
    { method: "DELETE", path: `/v1/sessions/${archived.sessionId}`, person: 204 },
    { method: "POST", path: `/v1/hosts/${spare.hostId}/revoke`, person: 200 },
  ];
  const followed = await world.request("/v1/events", {
    headers: { authorization: `Bearer ${token.token}`, upgrade: "websocket" },
  });
  assert.equal(followed.status, 403);
  assert.match(ProblemSchema.parse(await followed.json()).detail, REFUSED);
  assert.equal((await world.fetch(token, "GET", "/v1/events")).status, 200);
  const socket = openSocket(`${world.origin.replace("http", "ws")}/v1/events`, {
    headers: { authorization: `Bearer ${world.owner.token}` },
  });
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  socket.close();

  for (const row of rows) {
    const path = typeof row.path === "string" ? row.path : await row.path();
    const body = row.body === undefined ? undefined : JSON.stringify(row.body);
    const refused = await world.fetch(token, row.method, path, body);
    assert.equal(refused.status, 403, `${row.method} ${path} answered a turn ${refused.status}`);
    const problem = ProblemSchema.parse(await refused.json());
    assert.equal(problem.code, "Forbidden");
    assert.match(problem.detail, REFUSED, `${row.method} ${path}`);
    const person = await world.fetch(world.owner, row.method, path, body);
    assert.equal(person.status, row.person, `${row.method} ${path} answered a person ${await person.text()}`);
  }
  const kept = await (await owner("GET", `/v1/personas/${personaId}`)).json();
  const keptSet = await (await owner("GET", `/v1/secret-sets/${kept.secretSetId}`)).json();
  const config = JSON.stringify({
    config: {
      personas: [
        {
          name: kept.name,
          harness: kept.harness,
          secretSetName: keptSet.name,
          connectorNames: [],
          files: [],
          tumpelMcp: true,
        },
      ],
      secretSets: [{ name: keptSet.name, secrets: [] }],
      harnessPins: [],
      hosts: [],
      triggers: [],
    },
    files: [],
    secretValues: [],
    expiryValues: [],
  });
  assert.equal((await world.fetch(token, "POST", "/v1/tenant-config/apply", config)).status, 403);
  const applied = await world.fetch(world.owner, "POST", "/v1/tenant-config/apply", config);
  assert.equal(applied.status, 200, await applied.clone().text());
});

test("a turn can replace persona files and gets 403 if it changes the secret set or connectors", async (t) => {
  const world = await World.open({ vars: { R2_STUB_ORIGIN: "https://r2.example.test" } });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const { session, token } = await claimedForeman(world, host, personaId);
  const other = await world.fetch(
    world.owner,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({
      name: "other",
      secrets: [{ kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: "sk-ant-other" }],
    }),
  );
  const { secretSetId: otherSet } = SecretSetSchema.parse(await other.json());
  const docs = await world.fetch(
    world.owner,
    "POST",
    "/v1/static-connectors",
    JSON.stringify({ name: "docs", url: "https://mcp.example.com/mcp", token: "t0" }),
  );
  const { connectorId } = await docs.json();
  const filed = await world.fetch(
    world.owner,
    "POST",
    `/v1/personas/${personaId}/file-patches`,
    JSON.stringify({ kind: "Put", file: inlineFile("notes") }),
  );
  assert.equal(filed.status, 200, await filed.clone().text());
  const persona = await filed.json();
  const files = persona.files.map((file: { path: string; digest: string; sizeBytes: number }) => ({
    source: "Stored",
    path: file.path,
    digest: file.digest,
    sizeBytes: file.sizeBytes,
  }));
  const put = (body: Record<string, unknown>) =>
    world.fetch(
      token,
      "PUT",
      `/v1/personas/${personaId}`,
      JSON.stringify({
        name: "Kept",
        secretSetId: persona.secretSetId,
        connectorIds: [],
        files,
        tumpelMcp: true,
        ...body,
      }),
    );
  const patch = (body: Record<string, unknown>) =>
    world.fetch(token, "PATCH", `/v1/personas/${personaId}`, JSON.stringify(body));

  const renamed = await patch({ name: "Renamed" });
  assert.equal(renamed.status, 200, await renamed.clone().text());
  const unchanged = await patch({
    name: "Same",
    secretSetId: persona.secretSetId,
    connectorIds: [],
    boxMemoryMib: 4096,
    boxDiskMib: 65536,
    boxRetention: "Warm",
  });
  assert.equal(unchanged.status, 200, await unchanged.clone().text());
  const replaced = await put({ tumpelMcp: undefined });
  assert.equal(replaced.status, 200, await replaced.clone().text());
  const defaults = PersonaSchema.parse(await replaced.json());
  assert.deepEqual(
    [defaults.boxMemoryMib, defaults.boxDiskMib, defaults.boxRetention, defaults.tumpelMcp],
    [BoxMemoryLimit.DefaultMib, BoxDiskLimit.DefaultMib, "Auto", false],
  );
  const file = inlineFile("changed");
  const inline = await put({ name: "Inline", files: [file] });
  assert.equal(inline.status, 200, await inline.clone().text());
  const read = PersonaSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/personas/${personaId}`)).json());
  assert.deepEqual(
    [read.name, read.secretSetId, read.connectorIds, read.tumpelMcp],
    ["Inline", persona.secretSetId, [], true],
  );
  assert.equal(read.files.length, 1);
  const [stored] = read.files;
  assert.ok(stored?.source === "Inline");
  assert.deepEqual([stored.path, stored.content], [file.path, file.content]);

  for (const [answered, body] of [
    [await patch({ secretSetId: otherSet }), "PATCH secretSetId"],
    [await patch({ connectorIds: [connectorId] }), "PATCH connectorIds"],
    [await put({ secretSetId: otherSet }), "PUT secretSetId"],
    [await put({ connectorIds: [connectorId] }), "PUT connectorIds"],
  ] as const) {
    assert.equal(answered.status, 403, body);
    assert.match(ProblemSchema.parse(await answered.json()).detail, /only a person chooses which secrets/, body);
  }
  const cleared = await put({ files: [] });
  assert.equal(cleared.status, 200, await cleared.clone().text());
  assert.deepEqual(PersonaSchema.parse(await cleared.json()).files, []);
  const filePatch = { kind: "Put", file: inlineFile("from a turn") };
  const overMcp = await tool(world, token, "tumpel_persona_patch_file", { personaId, ...filePatch });
  assert.equal(overMcp.ok, true, overMcp.text);
  const [patched] = PersonaSchema.parse(JSON.parse(overMcp.text)).files;
  assert.ok(patched?.source === "Inline");
  assert.equal(patched.content, filePatch.file.content);
  const upload = { digest: "a".repeat(64), sizeBytes: 100_000 };
  const signed = await world.fetch(token, "POST", "/v1/personas/file-uploads", JSON.stringify(upload));
  assert.equal(signed.status, 200, await signed.clone().text());
  const signedOverMcp = await tool(world, token, "tumpel_persona_upload_file", upload);
  assert.equal(signedOverMcp.ok, true, signedOverMcp.text);
  for (const response of [await signed.json(), JSON.parse(signedOverMcp.text)]) {
    const { uploadUrl } = PersonaFileUploadSchema.parse(response);
    const { searchParams } = new URL(uploadUrl);
    assert.equal(searchParams.get("X-Tumpel-Checksum"), Buffer.from(upload.digest, "hex").toString("base64"));
    assert.equal(searchParams.get("X-Tumpel-Length"), String(upload.sizeBytes));
  }
  const createdByTurn = await world.fetch(
    token,
    "POST",
    "/v1/personas",
    JSON.stringify({ name: "Crew", harness: "ClaudeCode", secretSetId: otherSet, connectorIds: [] }),
  );
  assert.equal(createdByTurn.status, 403);

  assert.equal((await world.fetch(token, "POST", `/v1/sessions/${crypto.randomUUID()}/archive`)).status, 404);
  const tagged = await world.fetch(
    token,
    "PUT",
    `/v1/sessions/${session.sessionId}/tags`,
    JSON.stringify({ tags: ["crew:a"] }),
  );
  assert.equal(tagged.status, 200, await tagged.clone().text());
  const planned = await world.fetch(token, "POST", "/v1/tenant-config/plan", "{}");
  assert.notEqual(planned.status, 403);
  assert.equal((await world.fetch(token, "GET", "/v1/hosts")).status, 200);
  assert.equal((await world.fetch(token, "GET", "/v1/secret-sets")).status, 200);
});

for (const operation of ["PUT", "file patch"] as const) {
  test(`a person's binding changes survive a turn's ${operation} paused at the file store`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const host = await world.hostOnline("host-1");
    const personaId = await mcpPersona(world);
    const { token } = await claimedForeman(world, host, personaId);
    const other = await world.fetch(
      world.owner,
      "POST",
      "/v1/secret-sets",
      JSON.stringify({
        name: "other",
        secrets: [{ kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: "sk-ant-other" }],
      }),
    );
    const { secretSetId: otherSet } = SecretSetSchema.parse(await other.json());
    const docs = await world.fetch(
      world.owner,
      "POST",
      "/v1/static-connectors",
      JSON.stringify({ name: "docs", url: "https://mcp.example.com/mcp", token: "t0" }),
    );
    const { connectorId } = ConnectorSchema.parse(await docs.json());
    const path = `/v1/personas/${personaId}`;
    const persona = PersonaSchema.parse(await (await world.fetch(world.owner, "GET", path)).json());
    const file = inlineFile("from a turn");
    const storing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const put = world.store.put.bind(world.store);
    t.mock.method(world.store, "put", async (...args: Parameters<typeof put>) => {
      storing.resolve();
      await release.promise;
      return put(...args);
    });
    const updated =
      operation === "PUT"
        ? world.fetch(
            token,
            "PUT",
            path,
            JSON.stringify({
              name: "Turn",
              secretSetId: persona.secretSetId,
              connectorIds: persona.connectorIds,
              files: [file],
              tumpelMcp: true,
            }),
          )
        : world.fetch(token, "POST", `${path}/file-patches`, JSON.stringify({ kind: "Put", file }));
    try {
      await Promise.race([
        storing.promise,
        updated.then((response) => assert.fail(`file write finished before storage with status ${response.status}`)),
      ]);
      const moved = await request(`${world.origin}${path}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${world.owner.token}`, "content-type": "application/json" },
        body: JSON.stringify({ secretSetId: otherSet, connectorIds: [connectorId] }),
      });
      assert.equal(moved.status, 200, await moved.clone().text());
    } finally {
      release.resolve();
    }
    const response = await updated;
    assert.equal(response.status, 200, await response.clone().text());
    const after = PersonaSchema.parse(await (await world.fetch(world.owner, "GET", path)).json());
    assert.deepEqual([after.secretSetId, after.connectorIds], [otherSet, [connectorId]]);
    const [stored] = after.files;
    assert.ok(stored?.source === "Inline");
    assert.equal(stored.content, file.content);
  });
}

test("a turn token acts only in its own tenant, never on another session's subscription, and stops working when its turn ends", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await claimedForeman(world, host, personaId);
  const crew = await claimedForeman(world, host, personaId);

  const outsider = await world.tenant("outsider", "Free");
  const foreign = await world.fetch(
    outsider,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({ name: "theirs", secrets: [] }),
  );
  assert.equal(foreign.status, 200, await foreign.clone().text());
  const { secretSetId } = SecretSetSchema.parse(await foreign.json());
  assert.equal((await world.fetch(crew.token, "GET", `/v1/secret-sets/${secretSetId}`)).status, 404);
  const listed = SecretSetSchema.array().parse(await (await world.fetch(crew.token, "GET", "/v1/secret-sets")).json());
  assert.deepEqual(
    listed.filter((set) => set.secretSetId === secretSetId),
    [],
  );

  const subscription = await world.subscribe(foreman.session, {
    prompt: "keep going",
    goal: "done",
    events: ["TurnCompleted"],
    crewTags: [],
  });
  const paused = await tool(world, crew.token, "tumpel_subscription_pause", {
    subscriptionId: subscription.subscriptionId,
    message: "stop",
  });
  assert.equal(paused.ok, false, paused.text);
  assert.match(paused.text, /a session changes only its own subscriptions/);

  assert.equal((await world.fetch(crew.token, "GET", "/v1/whoami")).status, 200);
  await host.finishes(crew.offer);
  assert.equal((await world.fetch(crew.token, "GET", "/v1/whoami")).status, 401);
  assert.equal((await world.fetch(crew.token, "POST", "/v1/enrolment-tokens", "{}")).status, 401);
});

test("over MCP a turn token is refused sign-in setups, OpenRouter, host tokens, invitations and session deletes, and a person's same calls succeed", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.releases.put(
    "current.json",
    JSON.stringify({
      ...CLAUDE_CODE_AMD64_RELEASE,
      harnessLayers: [
        ...CLAUDE_CODE_AMD64_RELEASE.harnessLayers,
        {
          harness: "Codex",
          harnessVersion: CODEX_VERSION,
          architecture: "Amd64",
          layerDigest: "7".repeat(64),
          manifestDigest: "8".repeat(64),
          sizeBytes: 65536,
        },
      ],
    }),
  );
  await world.passes(RELEASE_CACHE_MS + 1);
  const host = await world.hostOnline("host-1");
  const { token } = await claimedForeman(world, host, await mcpPersona(world));
  const codexSet = await world.fetch(
    world.owner,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({ name: "codex sign-in", secrets: [] }),
  );
  const { secretSetId: codexSetId } = SecretSetSchema.parse(await codexSet.json());
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({ name: "sign-in", secrets: [] }),
  );
  const { secretSetId } = SecretSetSchema.parse(await created.json());
  const archived = await world.startSession({ prompt: "short work", tags: [] });
  const done = host.takeOffer();
  await host.claims(done);
  await host.finishes(done);
  assert.equal((await world.fetch(world.owner, "POST", `/v1/sessions/${archived.sessionId}/archive`)).status, 200);

  const both = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const refused = await tool(world, token, name, args);
    assert.equal(refused.ok, false, `${name} answered a turn ${refused.text}`);
    assert.match(refused.text, REFUSED, name);
    const called = await tool(world, world.owner, name, args);
    assert.equal(called.ok, true, `${name} answered a person ${called.text}`);
    return called.text;
  };
  const codex = JSON.parse(await both("tumpel_claude_setup_start", { secretSetId: codexSetId, harness: "Codex" }));
  assert.equal(codex.harness, "Codex");
  const claude = JSON.parse(await both("tumpel_claude_setup_start", { secretSetId }));
  await both("tumpel_claude_setup_list", { secretSetId });
  await both("tumpel_claude_setup_get", { claudeSetupId: claude.claudeSetupId });
  const openRouter = JSON.parse(await both("tumpel_openrouter_authorize", { secretSetId }));
  await both("tumpel_openrouter_get_authorization", {
    openRouterAuthorizationId: openRouter.openRouterAuthorizationId,
  });
  await both("tumpel_host_mint_token", { expiresInSeconds: 3600 });
  await both("tumpel_invitation_create", { email: "crew@example.com", role: "Member" });
  await both("tumpel_session_delete", { sessionId: archived.sessionId });
});

test("an MCP tool call whose turn ends while its dispatch resolves the bearer again is refused", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { token, offer } = await claimedForeman(world, host, await mcpPersona(world));
  const dispatch = holdTenant(t, world, 1);
  const called = tool(world, token, "tumpel_whoami", {});
  await dispatch.arrived;
  await endTurn(world, host, offer);
  dispatch.open();
  const answered = await called;
  assert.equal(answered.ok, false, answered.text);
  assert.match(answered.text, /SignedOut/);
});

test("a REST call whose turn ends while the call resolves the bearer is refused", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { token, offer } = await claimedForeman(world, host, await mcpPersona(world));
  const resolving = holdTenant(t, world, 0);
  const called = request(`${world.origin}/v1/whoami`, { headers: { authorization: `Bearer ${token.token}` } });
  await resolving.arrived;
  await endTurn(world, host, offer);
  resolving.open();
  const answered = await called;
  assert.equal(answered.status, 401, await answered.clone().text());
  assert.equal(ProblemSchema.parse(await answered.json()).code, "SignedOut");
});
