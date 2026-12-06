import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { test } from "node:test";
import { ProblemSchema, SecretSetSchema } from "@tumpel/schemas";
import { HARNESS_CATALOG } from "../../src/harness-catalog.ts";
import { installApp } from "./harness/github.ts";
import { openSocket } from "./harness/server.ts";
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

type Row = { method: string; path: string | (() => Promise<string>); body?: unknown; person: number };

test("a turn token is refused 403 on every person-only operation over REST, and the same valid request from a person succeeds", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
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
    await owner("POST", "/v1/oauth-connectors", { name: "tracker", url: "https://mcp.tracker.example/mcp" }),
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
  const persona = await (await owner("GET", `/v1/personas/${personaId}`)).json();
  await installApp(world.db, TENANT_ID, "acme");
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
        repository: "https://github.com/acme/app",
        prebuildTemplateId: template.prebuildTemplateId,
        prebuildTemplateVersion: template.versions[0].prebuildTemplateVersion,
        replace: false,
      },
      person: 409,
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
      person: 422,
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
    { method: "PATCH", path: `/v1/personas/${personaId}`, body: { connectorIds: [] }, person: 200 },
    {
      method: "PUT",
      path: `/v1/personas/${personaId}`,
      body: { name: persona.name, secretSetId: persona.secretSetId, connectorIds: [], files: [], tumpelMcp: true },
      person: 200,
    },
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

test("a turn keeps its crew operations, may edit a persona's other fields and is refused a persona write that changes its set", async (t) => {
  const world = await World.open();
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
  const { secretSetId } = SecretSetSchema.parse(await other.json());

  const renamed = await world.fetch(token, "PATCH", `/v1/personas/${personaId}`, JSON.stringify({ name: "Renamed" }));
  assert.equal(renamed.status, 200, await renamed.clone().text());
  const moved = await world.fetch(token, "PATCH", `/v1/personas/${personaId}`, JSON.stringify({ secretSetId }));
  assert.equal(moved.status, 403);
  assert.match(ProblemSchema.parse(await moved.json()).detail, /only a person chooses which secrets/);
  const persona = await world.fetch(token, "GET", `/v1/personas/${personaId}`);
  const current = await persona.json();
  const replaced = await world.fetch(
    token,
    "PUT",
    `/v1/personas/${personaId}`,
    JSON.stringify({ name: current.name, secretSetId, connectorIds: [], files: [] }),
  );
  assert.equal(replaced.status, 403);
  const createdByTurn = await world.fetch(
    token,
    "POST",
    "/v1/personas",
    JSON.stringify({ name: "Crew", harness: "ClaudeCode", secretSetId, connectorIds: [] }),
  );
  assert.equal(createdByTurn.status, 403);
  const movedByPerson = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${personaId}`,
    JSON.stringify({ secretSetId }),
  );
  assert.equal(movedByPerson.status, 200, await movedByPerson.clone().text());
  for (const binding of [{ secretSetId }, { connectorIds: [] }]) {
    const kept = await world.fetch(token, "PATCH", `/v1/personas/${personaId}`, JSON.stringify(binding));
    assert.equal(kept.status, 403, JSON.stringify(binding));
  }
  const filed = await world.fetch(
    token,
    "POST",
    `/v1/personas/${personaId}/file-patches`,
    JSON.stringify({
      kind: "Put",
      file: { source: "Inline", path: ".claude/CLAUDE.md", content: Buffer.from("notes").toString("base64") },
    }),
  );
  assert.equal(filed.status, 200, await filed.clone().text());
  assert.equal((await filed.json()).secretSetId, secretSetId);
  assert.equal((await world.fetch(token, "POST", "/v1/sessions/missing/archive")).status, 404);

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
  const host = await world.hostOnline("host-1");
  const { token } = await claimedForeman(world, host, await mcpPersona(world));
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
  const codex = await tool(world, token, "tumpel_claude_setup_start", { secretSetId, harness: "Codex" });
  assert.match(codex.text, REFUSED);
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

test("an MCP tool call whose turn ends after the MCP request signed in and before the call dispatches is refused", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { token, offer } = await claimedForeman(world, host, await mcpPersona(world));
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let signedIn = (): void => undefined;
  const signing = new Promise<void>((resolve) => {
    signedIn = resolve;
  });
  const prepare = world.db.prepare.bind(world.db);
  let gated = false;
  t.mock.method(world.db, "prepare", (query: string) => {
    const statement = prepare(query);
    if (gated || !query.startsWith("SELECT role FROM memberships") || !/mcpCaller/.test(new Error().stack ?? ""))
      return statement;
    gated = true;
    const first = statement.first.bind(statement);
    statement.first = async (column?: string) => {
      signedIn();
      await held;
      return first(column);
    };
    return statement;
  });
  const called = tool(world, token, "tumpel_whoami", {});
  await signing;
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
  release();
  const answered = await called;
  assert.equal(answered.ok, false, answered.text);
  assert.match(answered.text, /SignedOut/);
});
