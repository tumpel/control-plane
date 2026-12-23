import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Webhook } from "standardwebhooks";
import { createTestHarness, unstable_readConfig } from "wrangler";
import { sha256Hex } from "../src/crypto.ts";
import { seal } from "../src/envelope.ts";
import { keyStoreOf } from "../src/key-store.ts";
import { emptySessionDetails, emptyTurnDetails } from "../src/tenant-records.ts";
import { mintTurnToken, TURN_TOKEN_SIGNING_PURPOSE } from "../src/turn-token.ts";

type LocalEnv = {
  DB: { prepare(query: string): { run(): Promise<unknown> } };
  HOST: { getByName(name: string): { pass(ms: number, hostId: string): Promise<number> } };
};

const MINUTE = 60_000;
const DAY = 86_400_000;
const NEVER = 99_999_999_999_999;
const SOFT = 120;
const HARD = 200;
const NONE = "00000000-0000-4000-8000-000000000000";
const SECRETS_KEK = randomBytes(32).toString("base64");
const root = fileURLToPath(new URL("..", import.meta.url));
const config = unstable_readConfig({ config: `${root}/wrangler.jsonc` });
const harness = createTestHarness({
  root,
  workers: [
    {
      config: {
        ...config,
        main: "local/clocked-worker.ts",
        triggers: { crons: [] },
        ratelimits: config.ratelimits.map((edge: { simple: object }) => ({
          ...edge,
          simple: { ...edge.simple, limit: 1_000_000 },
        })),
        vars: {
          ...config.vars,
          DASHBOARD_ORIGIN: "http://dashboard.localhost",
          ISSUER_HOSTNAME: "issuer.localhost",
          SECRETS_KEK,
          TUMPEL_LIMITS: { ...(config.vars.TUMPEL_LIMITS as object), writesPerMinute: HARD, softWritesPerMinute: SOFT },
        },
      },
    },
  ],
});
const worker = harness.getWorker();
let env: LocalEnv;
let origin: string;

const pass = (ms: number): Promise<number> => env.HOST.getByName("clock").pass(ms, "clock");

const inTenant = async (tenantId: string, statement: string): Promise<unknown> =>
  (await worker.getDurableObjectStorage("TENANT", { name: tenantId })).exec(statement);

const signIn = async (tenantId: string): Promise<{ device: string; session: string; access: string }> => {
  const [device, access] = [randomBytes(32).toString("base64url"), randomBytes(32).toString("base64url")];
  const person = `person-${tenantId}`;
  for (const statement of [
    `INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('${tenantId}', 'named', 1, 1)`,
    `INSERT INTO principals (principal_id, email, created_at, updated_at) VALUES ('${person}', '${person}@localhost', 1, 1)`,
    `INSERT INTO memberships (tenant_id, principal_id, role, created_at) VALUES ('${tenantId}', '${person}', 'Owner', 1)`,
    `INSERT INTO devices (device_id, token_sha256, tenant_id, principal_id, name, created_at, last_used_at)
     VALUES ('device-${tenantId}', '${await sha256Hex(device)}', '${tenantId}', '${person}', 'laptop', 1, 1)`,
    `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES ('${tenantId}', 'Claude', '[]', 1)`,
    `INSERT INTO oauth_tokens (token_sha256, grant_id, client_id, tenant_id, principal_id, kind, created_at, expires_at)
     VALUES ('${await sha256Hex(access)}', 'grant-${tenantId}', '${tenantId}', '${tenantId}', '${person}', 'access', 1, ${NEVER})`,
  ])
    await env.DB.prepare(statement).run();
  const running = { ...emptySessionDetails, endpoint: origin, modelSource: "Call", boxRetention: "Off" };
  const details = JSON.stringify({ ...running, newestTurnId: "a", openTurnIds: ["a"] });
  await inTenant(
    tenantId,
    `INSERT INTO session_records (session_id, is_open, state, entered_at, principal_id, persona_id, repository, harness, harness_version,
       model, host_id, box_id, box_memory_mib, box_disk_mib, last_turn_id, last_turn_state, last_turn_at, created_at, updated_at, details)
     VALUES ('a', 1, 'Running', 1, '${person}', 'persona', 'https://github.com/a/b', 'ClaudeCode', '1',
       'model', 'host', 'box', 64, 1024, 'a', 'Open', 1, 1, 1, '${details}')`,
  );
  await inTenant(
    tenantId,
    `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
     VALUES ('a', 'a', 1, 'Running', 'Working', 1, 'host', 'box', 1, 1, 'prompt',
       '${JSON.stringify({ ...emptyTurnDetails, model: "model", modelSource: "Call" })}')`,
  );
  const key = await keyStoreOf({ SECRETS_KEK }).signingKey(TURN_TOKEN_SIGNING_PURPOSE);
  const claims = { tenantId, principalId: person, sessionId: "a", turnId: "a", expiresAt: NEVER };
  return { device, access, session: await mintTurnToken(key, claims) };
};

const request = (method: string, path: string, token: string, body?: object): Promise<Response> =>
  fetch(new URL(path, origin), {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const statusesOf = async (count: number, send: () => Promise<Response>): Promise<Record<number, number>> => {
  const statuses: Record<number, number> = {};
  for (const { status } of await Promise.all(Array.from({ length: count }, send)))
    statuses[status] = (statuses[status] ?? 0) + 1;
  return statuses;
};

const limitsOf = async (token: string): Promise<{ profile: object; signals: unknown[] }> =>
  (await (await request("GET", "/v1/limits", token)).json()) as { profile: object; signals: unknown[] };

const answered = (): { call: string; status: number }[] =>
  harness.getLogs().flatMap(({ message }) => {
    const { message: kind, ...line } = message.startsWith("{") ? JSON.parse(message) : { message };
    return kind === "RequestAnswered" ? [line] : [];
  });

before(async () => {
  origin = (await harness.listen()).url.href;
  await worker.applyD1Migrations("DB");
  env = (await worker.getEnv()) as LocalEnv;
});

after(() => harness.close());

test("a tenant over its soft limit leaves one signal, and the next one only after a quiet minute", async () => {
  const tenantId = "table";
  const { device, session } = await signIn(tenantId);
  const crews = "DELETE /v1/crews/{crewId}";
  const deleteCrew = (count: number, token: string) =>
    statusesOf(count, () => request("DELETE", `/v1/crews/${NONE}`, token));
  const signals = async () => (await limitsOf(device)).signals;
  const start = await pass(0);

  await statusesOf(29, () => request("DELETE", `/v1/arbiters/${NONE}`, session));
  await deleteCrew(51, session);
  await deleteCrew(40, device);
  assert.deepEqual(await signals(), []);
  assert.deepEqual(await deleteCrew(1, device), { 404: 1 });
  assert.deepEqual(await deleteCrew(89, device), { 404: 79, 429: 10 });
  const passed = { event: "SoftLimitPassed", tenantId, limit: "Writes", scope: "Tenant", softPerMinute: SOFT };
  const first = {
    ...passed,
    eventId: 1,
    createdAt: start,
    sessionId: "a",
    used: 121,
    since: start,
    most: {
      client: { kind: "Session", sessionId: "a" },
      used: 80,
      calls: [
        { call: crews, used: 51 },
        { call: "DELETE /v1/arbiters/{arbiterId}", used: 29 },
      ],
    },
  };
  assert.deepEqual(await signals(), [first]);

  await pass(MINUTE);
  await deleteCrew(130, device);
  await pass(MINUTE);
  await deleteCrew(90, device);
  assert.deepEqual(await signals(), [first]);

  const again = await pass(MINUTE);
  await deleteCrew(21, session);
  await deleteCrew(100, device);
  const byDevice = { client: { kind: "Device", deviceId: `device-${tenantId}`, name: "laptop" } };
  const second = {
    ...passed,
    eventId: 2,
    createdAt: again,
    used: 121,
    since: again,
    most: { ...byDevice, used: 100, calls: [{ call: crews, used: 100 }] },
  };
  assert.deepEqual(await signals(), [second, first]);

  const later = await pass(8 * DAY);
  await deleteCrew(121, device);
  const most = { ...byDevice, used: 121, calls: [{ call: crews, used: 121 }] };
  assert.deepEqual(await signals(), [{ ...second, eventId: 3, createdAt: later, since: later, most }]);
});

test("a signal and the request log name a device and an MCP sign-in, and only a verified webhook delivery counts", async (t) => {
  const tenantId = "00000000-0000-4000-8000-000000000001";
  const { device, access } = await signIn(tenantId);
  const secret = `whsec_${randomBytes(24).toString("base64")}`;
  const source = createServer((_, outgoing) => outgoing.end(JSON.stringify({ events: [] })));
  t.after(() => source.close());
  await new Promise<void>((resolve) => source.listen(0, "127.0.0.1", resolve));
  const { port } = source.address() as AddressInfo;
  const [key] = (await inTenant(tenantId, "SELECT wrapped FROM data_keys")) as { wrapped: string }[];
  assert.ok(key);
  const dataKey = await keyStoreOf({ SECRETS_KEK }).unwrap(key.wrapped);
  const token = await seal(dataKey, "token", `connector/${NONE}/credential`);
  for (const statement of [
    `INSERT INTO connector_names VALUES ('${NONE}', 'recall', 1, 1)`,
    `INSERT INTO static_connectors VALUES ('${NONE}', 'http://127.0.0.1:${port}/mcp')`,
    `INSERT INTO static_connector_tokens VALUES ('${NONE}', '${token}', 1)`,
    `INSERT INTO recall_webhooks VALUES ('${NONE}', 'http://127.0.0.1:${port}', 'account', 'hook', '${secret}', 0)`,
  ])
    await inTenant(tenantId, statement);
  const since = await pass(MINUTE);
  const deliver = (signature: string): Promise<Response> =>
    fetch(new URL(`/v1/recall/webhook/${tenantId}/${NONE}`, origin), {
      method: "POST",
      headers: {
        "webhook-id": "delivery",
        "webhook-timestamp": String(Math.floor(since / 1000)),
        "webhook-signature": signature,
      },
      body: "{}",
    });
  const deleteOverMcp = async (): Promise<void> => {
    const params = { name: "tumpel_crew_delete", arguments: { crewId: NONE } };
    await request("POST", "/mcp", access, { jsonrpc: "2.0", id: 1, method: "tools/call", params });
  };
  const signature = new Webhook(secret).sign("delivery", new Date(since), "{}");
  assert.deepEqual(await statusesOf(SOFT - 2, () => deliver(signature)), { 204: SOFT - 2 });
  assert.deepEqual(await statusesOf(5, () => deliver("v1,none")), { 401: 5 });

  harness.clearLogs();
  await deliver("v1,none");
  await request("DELETE", `/v1/crews/${NONE}`, device);
  await deleteOverMcp();
  assert.deepEqual((await limitsOf(device)).signals, []);
  await deleteOverMcp();
  const { profile, signals } = await limitsOf(device);
  assert.deepEqual(signals, [
    {
      event: "SoftLimitPassed",
      eventId: 1,
      tenantId,
      createdAt: since,
      limit: "Writes",
      scope: "Tenant",
      softPerMinute: SOFT,
      used: SOFT + 1,
      since,
      most: {
        client: { kind: "SignIn", grantId: `grant-${tenantId}`, name: "Claude" },
        used: 2,
        calls: [{ call: "DELETE /v1/crews/{crewId}", used: 2 }],
      },
    },
  ]);

  await request("PUT", "/v1/limits", device, { ...profile, writesPerMinute: 4 });
  await request("DELETE", `/v1/crews/${NONE}`, device);
  await deleteOverMcp();
  await fetch(new URL("/v1/crews", origin), { method: "OPTIONS" });
  await fetch(new URL("/v1/crews/quiet/river", origin));
  const tooLarge = "x".repeat(4_000_001);
  await fetch(new URL(`/v1/crews/${NONE}`, origin), { method: "PUT", body: tooLarge });
  await fetch(new URL("/v1/crews/quiet/river", origin), { method: "PUT", body: tooLarge });
  const deletion = "DELETE /v1/crews/{crewId}";
  const byDevice = { tenantId, clientKind: "Device", clientId: `device-${tenantId}` };
  const bySignIn = { tenantId, clientKind: "SignIn", clientId: `grant-${tenantId}` };
  assert.deepEqual(answered(), [
    { call: "POST /v1/recall/webhook/{tenantId}/{connectorId}", status: 401 },
    { call: deletion, status: 404, ...byDevice },
    { call: deletion, status: 404, ...bySignIn },
    { call: "POST /mcp", status: 200, ...bySignIn },
    { call: "GET /v1/limits", status: 200, ...byDevice },
    { call: deletion, status: 404, ...bySignIn },
    { call: "POST /mcp", status: 200, ...bySignIn },
    { call: "GET /v1/limits", status: 200, ...byDevice },
    { call: "PUT /v1/limits", status: 200, ...byDevice },
    { call: deletion, status: 429, ...byDevice },
    { call: deletion, status: 429, ...bySignIn },
    { call: "POST /mcp", status: 200, ...bySignIn },
    { call: "Unrouted", status: 204 },
    { call: "Unrouted", status: 404 },
    { call: "PUT /v1/crews/{crewId}", status: 413 },
    { call: "Unrouted", status: 413 },
  ]);
});

test("the limits show a usage warning that the event log already holds, until the log drops it", async () => {
  const tenantId = "warned";
  const { device } = await signIn(tenantId);
  const createdAt = await pass(MINUTE);
  const resetsAt = new Date(createdAt + DAY).toISOString();
  const use = { tier: "Configured", measure: "RowsRead", window: "Day", used: 80, limit: 100, resetsAt };
  const warning = { event: "UsageNearLimit", ...use };
  const store = async (eventId: number, at: number, payload: object): Promise<unknown> =>
    inTenant(
      tenantId,
      `INSERT INTO event_pages VALUES (${eventId}, ${eventId}, ${at}, '${JSON.stringify([{ eventId, createdAt: at, payload }])}')`,
    );

  await store(1, createdAt, warning);
  await store(2, createdAt, { event: "HostOnline", hostId: "host" });
  assert.deepEqual((await limitsOf(device)).signals, [{ ...warning, eventId: 1, tenantId, createdAt }]);
  await store(3, createdAt + 8 * DAY, { event: "HostOnline", hostId: "host" });
  assert.deepEqual((await limitsOf(device)).signals, []);
});

test("the request log names every operation the Worker serves by its published path", async () => {
  const document = readFileSync(fileURLToPath(import.meta.resolve("@tumpel/openapi/openapi.json")), "utf8");
  const { paths } = JSON.parse(document) as { paths: Record<string, object> };
  const issuerPaths = ["/.well-known/jwks.json", "/.well-known/openid-configuration"];
  const wrong: string[] = [];
  for (const [path, operations] of Object.entries(paths)) {
    const url = path.replace(/\{\w+\}/g, "Quiet%20River");
    for (const method of Object.keys(operations).map((name) => name.toUpperCase())) {
      harness.clearLogs();
      if (issuerPaths.includes(path)) await worker.fetch(`http://issuer.localhost${url}`);
      else await fetch(new URL(url, origin), { method, redirect: "manual" });
      const [line] = answered();
      if (line?.call !== `${method} ${path}`) wrong.push(`${method} ${path}: ${line?.call} ${line?.status}`);
    }
  }
  assert.deepEqual(wrong, [
    "POST /v1/connector-webhooks/{tenantId}/{connectorId}: Unrouted 404",
    "POST /v1/tools: Unrouted 404",
    "GET /v1/tools: Unrouted 404",
    "GET /v1/tools/{toolId}: Unrouted 404",
    "PATCH /v1/tools/{toolId}: Unrouted 404",
    "POST /v1/tools/{toolId}/versions: Unrouted 404",
    "GET /v1/tools/{toolId}/versions: Unrouted 404",
  ]);
});
