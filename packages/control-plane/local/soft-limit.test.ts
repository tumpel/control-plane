import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { TenantApiProtocol } from "@tumpel/schemas";
import { createTestHarness, unstable_readConfig } from "wrangler";
import { sha256Hex } from "../src/crypto.ts";
import type { ClientCall, SignedInClient } from "../src/soft-limit.ts";
import { tenantApi } from "../src/tenant-api.ts";

type LocalEnv = {
  DB: { prepare(query: string): { run(): Promise<unknown> } };
  HOST: { getByName(name: string): { pass(ms: number, hostId: string): Promise<number> } };
  TENANT: {
    getByName(name: string): ReturnType<Parameters<typeof tenantApi>[0]["getByName"]> & {
      handleForTenant(request: object, writes: number, waker: null, by?: ClientCall): Promise<object>;
    };
  };
};

const MINUTE = 60_000;
const SOFT = 120;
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
        vars: {
          ...config.vars,
          DASHBOARD_ORIGIN: "http://dashboard.localhost",
          SECRETS_KEK: randomBytes(32).toString("base64"),
          TUMPEL_LIMITS: { ...(config.vars.TUMPEL_LIMITS as object), writesPerMinute: 200, softWritesPerMinute: SOFT },
        },
      },
    },
  ],
});
const worker = harness.getWorker();
let env: LocalEnv;
let origin: string;

const pass = (ms: number): Promise<number> => env.HOST.getByName("clock").pass(ms, "clock");

const write = (tenantId: string, writes: number, by?: ClientCall): Promise<object> => {
  const input = { tenantId, turnId: "none" };
  const read = { tenantApiVersion: TenantApiProtocol.Version, operation: "getTurn", input };
  return env.TENANT.getByName(tenantId).handleForTenant(read, writes, null, by);
};

const signalsOf = async (tenantId: string): Promise<unknown[]> =>
  (await tenantApi(env.TENANT, tenantId).call("readLimits", { tenantId })).limits.signals ?? [];

before(async () => {
  origin = (await harness.listen()).url.href;
  await worker.applyD1Migrations("DB");
  env = (await worker.getEnv()) as LocalEnv;
});

after(() => harness.close());

test("a tenant over its soft limit leaves one signal, and the next one only after a quiet minute", async () => {
  const session: SignedInClient = { kind: "Session", sessionId: "a" };
  const device: SignedInClient = { kind: "Device", deviceId: "b", name: "laptop" };
  const send = async (writes: number, client: SignedInClient, call: string): Promise<boolean> =>
    !("writeRateLimited" in (await write("table", writes, { client, call })));
  const start = await pass(0);

  await send(29, session, "POST /v1/sessions/{sessionId}/turns");
  await send(51, session, "POST /v1/sessions/{sessionId}/stop");
  await send(40, device, "POST /v1/crews");
  assert.deepEqual(await signalsOf("table"), []);
  assert.equal(await send(1, device, "POST /v1/crews"), true);
  assert.equal(await send(79, device, "POST /v1/crews"), true);
  assert.equal(await send(1, device, "POST /v1/crews"), false);
  const first = {
    event: "SoftLimitPassed",
    eventId: 1,
    tenantId: "table",
    createdAt: start,
    sessionId: "a",
    limit: "Writes",
    scope: "Tenant",
    softPerMinute: SOFT,
    used: 121,
    since: start,
    most: {
      client: session,
      used: 80,
      calls: [
        { call: "POST /v1/sessions/{sessionId}/stop", used: 51 },
        { call: "POST /v1/sessions/{sessionId}/turns", used: 29 },
      ],
    },
  };
  assert.deepEqual(await signalsOf("table"), [first]);

  await pass(MINUTE);
  await send(130, device, "POST /v1/crews");
  await pass(MINUTE);
  await send(90, device, "POST /v1/crews");
  assert.deepEqual(await signalsOf("table"), [first]);

  const again = await pass(MINUTE);
  await send(21, session, "POST /v1/sessions");
  await send(100, device, "POST /v1/crews");
  const second = {
    event: "SoftLimitPassed",
    eventId: 2,
    tenantId: "table",
    createdAt: again,
    limit: "Writes",
    scope: "Tenant",
    softPerMinute: SOFT,
    used: 121,
    since: again,
    most: { client: device, used: 100, calls: [{ call: "POST /v1/crews", used: 100 }] },
  };
  assert.deepEqual(await signalsOf("table"), [second, first]);

  await pass(2 * MINUTE);
  await send(121, session, "POST /v1/sessions");
  assert.equal((await signalsOf("table")).length, 3);
});

test("a signal and the request log name a device and an MCP sign-in by the call they made, and never a webhook delivery", async () => {
  const tenantId = "00000000-0000-4000-8000-000000000001";
  const [device, access] = [randomBytes(32).toString("base64url"), randomBytes(32).toString("base64url")];
  for (const statement of [
    `INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('${tenantId}', 'named', 1, 1)`,
    "INSERT INTO principals (principal_id, email, created_at, updated_at) VALUES ('person', 'person@localhost', 1, 1)",
    `INSERT INTO memberships (tenant_id, principal_id, role, created_at) VALUES ('${tenantId}', 'person', 'Owner', 1)`,
    `INSERT INTO devices (device_id, token_sha256, tenant_id, principal_id, name, created_at, last_used_at)
     VALUES ('device', '${await sha256Hex(device)}', '${tenantId}', 'person', 'laptop', 1, 1)`,
    "INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES ('client', 'Claude', '[]', 1)",
    `INSERT INTO oauth_tokens (token_sha256, grant_id, client_id, tenant_id, principal_id, kind, created_at, expires_at)
     VALUES ('${await sha256Hex(access)}', 'grant', 'client', '${tenantId}', 'person', 'access', 1, 99999999999999)`,
  ])
    await env.DB.prepare(statement).run();
  const crewId = "00000000-0000-4000-8000-000000000000";
  const request = (method: string, path: string, token: string, body?: object): Promise<Response> =>
    fetch(new URL(path, origin), {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const deleteOverMcp = async (): Promise<void> => {
    const params = { name: "tumpel_crew_delete", arguments: { crewId } };
    await request("POST", "/mcp", access, { jsonrpc: "2.0", id: 1, method: "tools/call", params });
  };
  const deliver = (): Promise<Response> =>
    fetch(new URL(`/v1/recall/webhook/${tenantId}/${crewId}`, origin), {
      method: "POST",
      headers: { "webhook-id": "delivery", "webhook-timestamp": "1", "webhook-signature": "v1,none" },
      body: "{}",
    });
  const since = await pass(MINUTE);
  harness.clearLogs();

  await write(tenantId, SOFT - 3);
  await deliver();
  await request("DELETE", `/v1/crews/${crewId}`, device);
  await deleteOverMcp();
  assert.deepEqual(await signalsOf(tenantId), []);
  await deleteOverMcp();
  const limits = (await (await request("GET", "/v1/limits", device)).json()) as { signals: unknown[] };
  assert.deepEqual(limits.signals, [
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
        client: { kind: "SignIn", grantId: "grant", name: "Claude" },
        used: 2,
        calls: [{ call: "DELETE /v1/crews/{crewId}", used: 2 }],
      },
    },
  ]);

  await write(tenantId, 80);
  await request("DELETE", `/v1/crews/${crewId}`, device);
  await deleteOverMcp();
  const deletion = "DELETE /v1/crews/{crewId}";
  const byDevice = { tenantId, clientKind: "Device", clientId: "device" };
  const bySignIn = { tenantId, clientKind: "SignIn", clientId: "grant" };
  assert.deepEqual(
    harness.getLogs().map(({ message }) => JSON.parse(message)),
    [
      { call: "POST /v1/recall/webhook/{tenantId}/{connectorId}", status: 401 },
      { call: deletion, status: 404, ...byDevice },
      { call: deletion, status: 404, ...bySignIn },
      { call: "POST /mcp", status: 200, ...bySignIn },
      { call: deletion, status: 404, ...bySignIn },
      { call: "POST /mcp", status: 200, ...bySignIn },
      { call: "GET /v1/limits", status: 200, ...byDevice },
      { call: deletion, status: 429, ...byDevice },
      { call: deletion, status: 429, ...bySignIn },
      { call: "POST /mcp", status: 200, ...bySignIn },
    ].map((answered) => ({ message: "RequestAnswered", ...answered })),
  );
});
