import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { TenantApiProtocol } from "@tumpel/schemas";
import { NONE, openWorker } from "./signed-in.ts";

const { answered, harness, origin, pass, request, signIn, tenant, worker } = await openWorker(1_000_000);

const SECOND = 1_000;

after(() => harness.close());

const outcome = async (response: Response) => {
  const { title } = (await response.json()) as { title?: string };
  return { status: response.status, title, retryAfter: response.headers.get("retry-after") };
};

const restarted = { status: 503, title: "Restarted during the request", retryAfter: "30" };

test("a request that a reset of the tenant ends gets 503 whatever the reset says, and a fault stays a 500", async () => {
  const { device } = await signIn("reset");
  const read = async () => outcome(await request("GET", "/v1/crews", device));
  await tenant("reset").endNext("Reset");
  harness.clearLogs();
  assert.deepEqual(await read(), restarted);
  const reason = "DurableObjectReset: Error: the platform reset the tenant";
  assert.ok(harness.getLogs().some(({ message }) => message.startsWith(reason)));
  await tenant("reset").endNext("Fault");
  assert.deepEqual(await read(), { status: 500, title: "Unexpected fault", retryAfter: null });
  assert.equal((await read()).status, 200);
});

test("only a signed-in person still reads the current release at the old address", async () => {
  const { device } = await signIn("reader");
  const path = "/v1/releases/current";
  assert.equal((await request("GET", path, device)).status, 200);
  assert.equal((await request("GET", path, "unknown")).status, 401);
  assert.equal((await fetch(new URL(path, origin))).status, 410);
});

test("a tenant still on older code answers 503 until the deploy reaches it, and restarts once every five seconds", async () => {
  const { device } = await signIn("rollout");
  const read = async () => outcome(await request("GET", "/v1/crews", device));
  const deploying = { status: 503, title: "Deploy in progress", retryAfter: "30" };
  const started = () => tenant("rollout").started();
  assert.equal((await read()).status, 200);
  await tenant("rollout").runOlderCode();
  await pass(5 * SECOND);

  assert.deepEqual([await read(), await started()], [restarted, 2]);
  assert.deepEqual([await read(), await read(), await started()], [deploying, deploying, 2]);
  const olderWorker = { tenantApiVersion: TenantApiProtocol.Version - 1, operation: "listCrews" };
  assert.ok("result" in (await tenant("rollout").handle({ ...olderWorker, input: { tenantId: "rollout" } })));
  await pass(5 * SECOND);
  assert.deepEqual([await read(), await started()], [restarted, 3]);

  await tenant("rollout").runDeployedCode();
  assert.equal((await read()).status, 200);
});

test("a Worker of the release before gets its requests and frames admitted, and restarts no tenant when it reads the limits", async () => {
  await signIn("before");
  const now = await pass(5 * SECOND);
  const ask = async (operation: string, input: object) => {
    const envelope = { tenantApiVersion: TenantApiProtocol.Version, operation, input };
    return JSON.stringify(await tenant("before").handle(envelope));
  };
  const tenantId = "before";
  const started = await tenant(tenantId).started();
  const request = { call: "POST /v1/sessions", kind: "Writes", budgets: "All", now };
  assert.equal(
    await ask("admit", { tenantId, sender: { kind: "Turn", turnId: "a" }, ...request }),
    '{"result":{"kind":"Admitted"}}',
  );
  const client = { kind: "Host", hostId: "host" };
  const most = { client, used: 221, calls: [{ call: "TurnLines", used: 221 }] };
  const passed = { limit: "HostFrames", scope: "Client", softPerMinute: 220, softBurst: 300, used: 221, since: now };
  assert.equal(await ask("recordSoftLimitPass", { tenantId, pass: { ...passed, most }, now }), '{"result":{}}');
  for (const operation of ["readUsage", "readLimits", "setLimits"])
    assert.equal(await ask(operation, { tenantId }), JSON.stringify({ refusal: "TenantOperationUnknown", operation }));
  await pass(5 * SECOND);
  assert.equal(await tenant(tenantId).started(), started);
});

test("the request log gives the call, the status and the signed-in client of each request, also inside an MCP call", async () => {
  const { device, access, session } = await signIn("logged");
  const params = { name: "tumpel_crew_delete", arguments: { crewId: NONE } };
  const tooLarge = "x".repeat(4_000_001);
  harness.clearLogs();
  await request("DELETE", `/v1/crews/${NONE}`, device);
  await request("DELETE", `/v1/crews/${NONE}`, session);
  await request("POST", "/mcp", access, { jsonrpc: "2.0", id: 1, method: "tools/call", params });
  await fetch(new URL("/v1/crews", origin), { method: "OPTIONS" });
  await fetch(new URL(`/v1/recall/webhook/${NONE}/${NONE}`, origin), { method: "POST" });
  await fetch(new URL(`/v1/crews/${NONE}`, origin), { method: "PUT", body: tooLarge });
  await fetch(new URL("/v1/crews/quiet/river", origin), { method: "PUT", body: tooLarge });
  const [call, tenantId] = ["DELETE /v1/crews/{crewId}", "logged"];
  const bySignIn = { tenantId, clientKind: "SignIn", clientId: "grant-logged" };
  assert.deepEqual(answered(), [
    { call, status: 404, tenantId, clientKind: "Device", clientId: "device-logged" },
    { call, status: 404, tenantId, clientKind: "Session", clientId: "a", turnId: "a" },
    { call, status: 404, ...bySignIn },
    { call: "POST /mcp", status: 200, ...bySignIn },
    { call: "Unrouted", status: 204 },
    { call: "POST /v1/recall/webhook/{tenantId}/{connectorId}", status: 401 },
    { call: "PUT /v1/crews/{crewId}", status: 413 },
    { call: "Unrouted", status: 413 },
  ]);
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
    "GET /v1/deployment-limits: Unrouted 404",
    "PATCH /v1/deployment-limits: Unrouted 404",
    "GET /v1/limits: Unrouted 404",
    "PUT /v1/limits: Unrouted 404",
    "POST /v1/tools: Unrouted 404",
    "GET /v1/tools: Unrouted 404",
    "GET /v1/tools/{toolId}: Unrouted 404",
    "PATCH /v1/tools/{toolId}: Unrouted 404",
    "POST /v1/tools/{toolId}/versions: Unrouted 404",
    "GET /v1/tools/{toolId}/versions: Unrouted 404",
  ]);
});
