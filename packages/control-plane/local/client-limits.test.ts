import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { Webhook } from "standardwebhooks";
import { TURN_TOKEN_PURPOSE, turnToken } from "../src/connector-oauth.ts";
import { seal } from "../src/envelope.ts";
import { keyStoreOf } from "../src/key-store.ts";
import {
  DAY,
  INSTALLATION,
  limit,
  MINUTE,
  NONE,
  openWorker,
  rate,
  refusal,
  SECRETS_KEK,
  statusesOf,
} from "./signed-in.ts";

const {
  answered,
  connectGitHub,
  deleteCrew,
  harness,
  inTenant,
  origin,
  pass,
  points,
  readLimits,
  request,
  ring,
  setLimits,
  signIn,
  webhookSecret,
  worker,
} = await openWorker(1_000_000);

const SECOND = 1_000;
const DELETE_CREW = "DELETE /v1/crews/{crewId}";

const boxCall = async (tenantId: string, path: string, holder: string): Promise<Response> => {
  const key = await keyStoreOf({ SECRETS_KEK }).signingKey(TURN_TOKEN_PURPOSE);
  return fetch(new URL(`/v1/turns/a/${path}`, origin), {
    method: "POST",
    headers: { authorization: `Bearer ${await turnToken(key, tenantId, "a", holder)}` },
  });
};

after(() => harness.close());

test("a session bursts to its soft and hard limit and gets quiet, while another client keeps writing", async () => {
  const tenantId = "table";
  const { device, access, session } = await signIn(tenantId);
  await setLimits(device, { writes: { soft: rate(4, 8), hard: rate(8, 14) } });
  const signals = async () => (await readLimits(device)).signals;
  const start = await pass(0);

  await statusesOf(6, () => request("DELETE", `/v1/arbiters/${NONE}`, session));
  await statusesOf(2, () => deleteCrew(session));
  assert.deepEqual(await signals(), []);
  assert.deepEqual(await statusesOf(6, () => deleteCrew(session)), { 404: 6 });
  const refused = await fetch(new URL(`/v1/crews/${NONE}`, origin), {
    method: "DELETE",
    headers: { authorization: `Bearer ${session}`, origin: "http://dashboard.localhost" },
  });
  assert.equal(refused.headers.get("retry-after"), "8");
  assert.match(refused.headers.get("access-control-expose-headers") ?? "", /retry-after/);
  assert.deepEqual(await refusal(refused), {
    status: 429,
    code: "RateLimited",
    detail:
      "Session a passed its hard limit of 14 writes at once and 8 a minute. Nothing of this request was written. Send it again after 8 seconds",
  });
  assert.equal((await deleteCrew(access)).status, 404);
  const first = {
    event: "SoftLimitPassed",
    eventId: 1,
    tenantId,
    createdAt: start,
    sessionId: "a",
    limit: "Writes",
    scope: "Client",
    softPerMinute: 4,
    softBurst: 8,
    used: 9,
    since: start,
    most: {
      client: { kind: "Session", sessionId: "a" },
      used: 9,
      calls: [
        { call: "DELETE /v1/arbiters/{arbiterId}", used: 6 },
        { call: DELETE_CREW, used: 3 },
      ],
    },
  };
  assert.deepEqual(await signals(), [first]);

  await pass(8 * SECOND);
  assert.equal((await deleteCrew(session)).status, 404);
  for (let minute = 1; minute <= 3; minute += 1) {
    await pass(MINUTE);
    assert.deepEqual(await statusesOf(6, () => deleteCrew(session)), { 404: 6 });
  }
  assert.deepEqual(await signals(), [first]);

  await pass(2 * MINUTE);
  const again = await pass(0);
  await statusesOf(9, () => deleteCrew(session));
  const calls = [{ call: DELETE_CREW, used: 9 }];
  const second = { ...first, eventId: 2, createdAt: again, since: again, most: { ...first.most, calls } };
  assert.deepEqual(await signals(), [second, first]);
});

test("the calls of a box count as reads of its session", async () => {
  const tenantId = "box";
  const { device } = await signIn(tenantId);
  await setLimits(device, { reads: limit(1, 2), writes: limit(1, 1) });
  await inTenant(
    tenantId,
    `INSERT INTO personas (persona_id, tenant_id, name, harness, tumpel_mcp, box_memory_mib, box_disk_mib, created_at, updated_at)
     VALUES ('persona', '${tenantId}', 'persona', 'ClaudeCode', 1, 4096, 20480, 1, 1)`,
  );
  const tokenCall = await boxCall(tenantId, "connectors/tumpel/token", "tumpel");
  assert.equal(tokenCall.status, 200, await tokenCall.text());
  assert.equal((await boxCall(tenantId, "connectors/tumpel/token", "tumpel")).status, 200);
  assert.equal((await boxCall(tenantId, "connectors/tumpel/token", "tumpel")).status, 429);
  const [signal] = (await readLimits(device)).signals ?? [];
  assert.ok(signal?.event === "SoftLimitPassed");
  assert.deepEqual(
    [signal.sessionId, signal.limit, signal.most?.calls],
    ["a", "Reads", [{ call: "POST /v1/turns/{turnId}/connectors/{connectorId}/token", used: 2 }]],
  );
});

test("ten refused writes of a turn store one wake, and counting a request writes no row", async () => {
  const tenantId = "wakes";
  const { device, session } = await signIn(tenantId);
  await setLimits(device, { writes: limit(1, 1) });
  const now = await pass(0);
  assert.equal((await deleteCrew(session)).status, 404);
  const rowsWritten = async () => (await inTenant(tenantId, "SELECT total_changes() AS rows"))[0]?.rows as number;
  const before = await rowsWritten();
  assert.equal((await deleteCrew(session)).status, 429);
  const refusedOnce = await rowsWritten();
  assert.ok(refusedOnce > before);
  assert.deepEqual(await statusesOf(9, () => deleteCrew(session)), { 429: 9 });
  assert.deepEqual(await statusesOf(5, () => request("GET", "/v1/crews", session)), { 200: 5 });
  assert.equal(await rowsWritten(), refusedOnce);
  const [row] = await inTenant(tenantId, "SELECT details ->> '$.rateLimitWakes' AS wakes FROM session_records");
  const refusedAt = new Date(now).toISOString();
  const wakeAt = new Date(now + MINUTE).toISOString();
  assert.deepEqual(JSON.parse(String(row?.wakes)), [{ wakeAt, action: DELETE_CREW, refusedAt, attempts: 0 }]);
});

test("a turn whose writes are refused while they fit again within a second is woken once a minute", async () => {
  const tenantId = "looping";
  const { device, session } = await signIn(tenantId);
  await setLimits(device, { writes: { soft: rate(1), hard: rate(200, 1) } });
  const refuse = async () => assert.deepEqual(await statusesOf(2, () => deleteCrew(session)), { 404: 1, 429: 1 });
  const wakes = async (): Promise<unknown> => {
    await ring(tenantId);
    return (await inTenant(tenantId, "SELECT count(*) AS turns FROM turn_records WHERE turn_id <> 'a'"))[0]?.turns;
  };
  await refuse();
  await pass(SECOND);
  assert.equal(await wakes(), 0);
  await refuse();
  await pass(MINUTE - SECOND);
  assert.equal(await wakes(), 1);
  await refuse();
  await pass(MINUTE - SECOND);
  assert.equal(await wakes(), 1);
  await pass(SECOND);
  assert.equal(await wakes(), 2);
});

test("a busy webhook source is refused while a session still writes, and a wrong signature takes nothing from it", async () => {
  const tenantId = "hooks";
  const { device, session } = await signIn(tenantId);
  await connectGitHub(tenantId);
  await setLimits(device, { webhookDeliveries: limit(2, 3) });
  const body = JSON.stringify({
    ref: "refs/heads/main",
    installation: { id: INSTALLATION },
    repository: { html_url: "https://github.com/local-user/sandbox" },
  });
  const deliver = (signature: string) =>
    fetch(new URL("/github/webhook", origin), {
      method: "POST",
      headers: { "x-github-event": "status", "x-github-delivery": "d", "x-hub-signature-256": `sha256=${signature}` },
      body,
    });
  const signature = createHmac("sha256", webhookSecret).update(body).digest("hex");
  assert.deepEqual(await statusesOf(5, () => deliver("0".repeat(64))), { 403: 5 });
  assert.deepEqual(await statusesOf(4, () => deliver(signature)), { 204: 3, 429: 1 });
  assert.equal((await deleteCrew(session)).status, 404);
  const [signal] = (await readLimits(device)).signals ?? [];
  assert.ok(signal?.event === "SoftLimitPassed");
  const source = `GitHub installation ${INSTALLATION}`;
  assert.deepEqual(signal.most, { client: { kind: "Webhook", source }, used: 3, calls: [{ call: "status", used: 3 }] });
  assert.deepEqual(
    points.filter(({ metric, index }) => metric === "controlplane.rate.refused" && index.endsWith(`:${tenantId}`)),
    [
      {
        metric: "controlplane.rate.refused",
        index: `control-plane:${tenantId}`,
        dimensions: { clientKind: "Webhook", limit: "WebhookDeliveries" },
      },
    ],
  );
});

test("a call of the Worker of the release before is served and counts for no client", async () => {
  const tenantId = "older";
  const { device } = await signIn(tenantId);
  await setLimits(device, { writes: limit(1, 1) });
  const { TENANT } = (await worker.getEnv()) as {
    TENANT: { getByName(name: string): { handleForTenant(...input: unknown[]): Promise<object> } };
  };
  const by = { client: { kind: "Device", deviceId: "d", name: "laptop" }, call: DELETE_CREW };
  const input = { tenantId, crewId: NONE };
  for (let call = 0; call < 3; call += 1) {
    const served = await TENANT.getByName(tenantId).handleForTenant(
      { tenantApiVersion: 108, operation: "deleteCrew", input },
      1,
      null,
      by,
      1,
    );
    assert.ok("result" in served, JSON.stringify(served));
  }
  assert.deepEqual((await readLimits(device)).signals, []);
});

test("a signal and the request log name a device and an MCP sign-in, and a connector's delivery counts once it is verified", async (t) => {
  const tenantId = "00000000-0000-4000-8000-000000000001";
  const { device, access } = await signIn(tenantId);
  await setLimits(device, { webhookDeliveries: limit(3, 4), writes: limit(1, 2) });
  const secret = `whsec_${randomBytes(24).toString("base64")}`;
  const source = createServer((_, outgoing) => outgoing.end(JSON.stringify({ events: [] })));
  t.after(() => source.close());
  await new Promise<void>((resolve) => source.listen(0, "127.0.0.1", resolve));
  const { port } = source.address() as AddressInfo;
  const [key] = await inTenant(tenantId, "SELECT wrapped FROM data_keys");
  const dataKey = await keyStoreOf({ SECRETS_KEK }).unwrap(String(key?.wrapped));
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
  assert.deepEqual(await statusesOf(5, () => deliver("v1,none")), { 401: 5 });
  assert.deepEqual(await statusesOf(3, () => deliver(signature)), { 204: 3 });
  assert.deepEqual((await readLimits(device)).signals, []);

  harness.clearLogs();
  const delivery = await deliver(signature);
  assert.equal(delivery.status, 204);
  const late = await refusal(await deliver(signature));
  assert.deepEqual([late.status, late.code], [429, "RateLimited"]);
  await deleteOverMcp();
  await deleteOverMcp();
  const passed = { event: "SoftLimitPassed", tenantId, createdAt: since, scope: "Client", since };
  assert.deepEqual((await readLimits(device)).signals, [
    {
      ...passed,
      eventId: 2,
      limit: "Writes",
      softPerMinute: 1,
      softBurst: 1,
      used: 2,
      most: {
        client: { kind: "SignIn", grantId: `grant-${tenantId}`, name: "Claude" },
        used: 2,
        calls: [{ call: DELETE_CREW, used: 2 }],
      },
    },
    {
      ...passed,
      eventId: 1,
      limit: "WebhookDeliveries",
      softPerMinute: 3,
      softBurst: 3,
      used: 4,
      most: {
        client: { kind: "Webhook", source: `connector ${NONE}` },
        used: 4,
        calls: [{ call: "webhook delivery", used: 4 }],
      },
    },
  ]);

  await deleteCrew(device);
  await deleteOverMcp();
  await fetch(new URL("/v1/crews", origin), { method: "OPTIONS" });
  await fetch(new URL("/v1/crews/quiet/river", origin));
  const tooLarge = "x".repeat(4_000_001);
  await fetch(new URL(`/v1/crews/${NONE}`, origin), { method: "PUT", body: tooLarge });
  await fetch(new URL("/v1/crews/quiet/river", origin), { method: "PUT", body: tooLarge });
  const byDevice = { tenantId, clientKind: "Device", clientId: `device-${tenantId}` };
  const bySignIn = { tenantId, clientKind: "SignIn", clientId: `grant-${tenantId}` };
  assert.deepEqual(answered(), [
    { call: "POST /v1/recall/webhook/{tenantId}/{connectorId}", status: 204 },
    { call: "POST /v1/recall/webhook/{tenantId}/{connectorId}", status: 429 },
    { call: DELETE_CREW, status: 404, ...bySignIn },
    { call: "POST /mcp", status: 200, ...bySignIn },
    { call: DELETE_CREW, status: 404, ...bySignIn },
    { call: "POST /mcp", status: 200, ...bySignIn },
    { call: "GET /v1/limits", status: 200, ...byDevice },
    { call: DELETE_CREW, status: 404, ...byDevice },
    { call: DELETE_CREW, status: 429, ...bySignIn },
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
  assert.deepEqual((await readLimits(device)).signals, [{ ...warning, eventId: 1, tenantId, createdAt }]);
  await store(3, createdAt + 8 * DAY, { event: "HostOnline", hostId: "host" });
  assert.deepEqual((await readLimits(device)).signals, []);
});
