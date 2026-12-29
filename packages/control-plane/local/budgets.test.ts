import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, request as send } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { Webhook } from "standardwebhooks";
import { signedHeaders } from "../../control-plane-test/test/signed-host.ts";
import { seal } from "../src/envelope.ts";
import { keyStoreOf } from "../src/key-store.ts";
import { INSTALLATION, MINUTE, NONE, openWorker, SECRETS_KEK, statusesOf } from "./signed-in.ts";

const BUDGET = 2;
const CEILING = 100;
const SETTLING_MS = 10_000;
const { db, harness, inTenant, origin, pass, webhookSecret, tenant, signIn, request, connectGitHub } = await openWorker(
  BUDGET,
  {},
  { TENANT_LIMIT: 3, EDGE_GUARD: CEILING },
);
const hostKeys = generateKeyPairSync("ed25519");

const postFrom = (localAddress: string, path: string, headers = {}, method = "POST"): Promise<number | undefined> =>
  new Promise((resolve, reject) => {
    send(new URL(path, origin), { method, localAddress, headers }, (answer) => {
      answer.resume();
      resolve(answer.statusCode);
    })
      .on("error", reject)
      .end(method === "POST" ? "{}" : undefined);
  });

const linesOf = (message: string): object[] =>
  harness.getLogs().flatMap((log) => {
    const { message: kind, ...line } = log.message.startsWith("{") ? JSON.parse(log.message) : { message: null };
    return kind === message ? [line] : [];
  });

const whoami = (token: string) => () => request("GET", "/v1/whoami", token);
const callTool = (token: string) => () =>
  request("POST", "/mcp", token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "tumpel_whoami", arguments: {} },
  });

const messageFrom = async (hostId: string, address: string, signed = true): Promise<number> => {
  const [path, body] = [`/v1/hosts/${hostId}/messages`, "not JSON"];
  const signature = signed ? signedHeaders(hostKeys.privateKey, "POST", path, body) : {};
  const sent = { method: "POST", headers: { ...signature, "cf-connecting-ip": address }, body };
  return (await harness.getWorker("tumpel-supervisor-api").fetch(path, sent)).status;
};

before(async () => {
  await signIn("hosts");
  const key = Buffer.from(hostKeys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
  for (const name of ["prodesk", "tumpel-host"])
    await db
      .prepare(
        `INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at)
         VALUES ('${name}', 'hosts', '${name}', 'Enrolled', 'Amd64', 1, 1, '${key}', 'v', 1, 1)`,
      )
      .run();
});
beforeEach(async () => {
  const left = MINUTE - (Date.now() % MINUTE);
  if (left < SETTLING_MS) await pause(left);
  harness.clearLogs();
});
after(() => harness.close());

test("a request without a valid sign-in counts for its address", async () => {
  assert.deepEqual([await postFrom("127.0.0.2", "/v1/tenants"), await postFrom("127.0.0.2", "/nowhere")], [401, 404]);
  assert.equal(await postFrom("127.0.0.2", "/mcp", { authorization: "Bearer wrong" }), 429);
  assert.deepEqual(linesOf("RequestRefused"), [{ endpoint: "NoClient", clientKind: "Address", clientId: "127.0.0.2" }]);
  assert.equal(await postFrom("127.0.0.3", "/v1/tenants"), 401);
});

test("a refused sign-in, device or session leaves the other clients and the tenant limit alone", async () => {
  for (const [client, clientKind, clientId] of [
    ["access", "SignIn", "grant-access"],
    ["device", "Device", "device-device"],
    ["session", "Session", "a"],
  ] as const) {
    harness.clearLogs();
    const signedIn = await signIn(client);
    const refused = [];
    for (let sent = 0; sent < 2 * BUDGET; sent += 1) {
      const answer = await whoami(signedIn[client])();
      if (answer.status !== 200) refused.push(answer);
    }
    assert.deepEqual(
      refused.map(({ status, headers }) => [status, headers.get("retry-after")]),
      [
        [429, "60"],
        [429, "60"],
      ],
    );
    assert.match(
      await (refused[0] as Response).text(),
      /passed its budget of requests a minute at the control plane API/,
    );
    const line = { endpoint: "ControlPlaneApi", tenantId: client, clientKind, clientId };
    assert.deepEqual([linesOf("RequestRefused"), linesOf("RequestAnswered").length], [[line, line], BUDGET]);
    const other = client === "device" ? signedIn.access : signedIn.device;
    assert.equal((await whoami(other)()).status, 200);
  }
});

test("a tenant past its limit is refused at both endpoints, and another tenant works on", async () => {
  const { device, access, session } = await signIn("crowded");
  assert.deepEqual(await statusesOf(2, whoami(device)), { 200: 2 });
  assert.equal((await callTool(access)()).status, 200);
  const refused = [await callTool(access)(), await whoami(session)()];
  assert.deepEqual(
    refused.map(({ status }) => status),
    [429, 429],
  );
  assert.match(await (refused[0] as Response).text(), /Tenant crowded passed the limit of requests a minute/);
  assert.deepEqual(linesOf("RequestRefused"), [
    { endpoint: "Tenant", tenantId: "crowded", clientKind: "SignIn", clientId: "grant-crowded" },
    { endpoint: "Tenant", tenantId: "crowded", clientKind: "Session", clientId: "a" },
  ]);
  assert.equal((await whoami((await signIn("quiet")).device)()).status, 200);
});

test("the MCP server has a budget of its own, and one tool call counts once", async () => {
  const { session } = await signIn("tools");
  assert.deepEqual(await statusesOf(3, callTool(session)), { 200: 2, 429: 1 });
  assert.deepEqual(linesOf("RequestRefused"), [
    { endpoint: "McpServer", tenantId: "tools", clientKind: "Session", clientId: "a" },
  ]);
  assert.equal((await whoami(session)()).status, 200);
});

test("a session past its budget is refused before anything reaches its tenant", async () => {
  const { device, session } = await signIn("unread");
  assert.deepEqual(await statusesOf(2, whoami(session)), { 200: 2 });
  await tenant("unread").endNext("Fault");
  assert.equal((await whoami(session)()).status, 429);
  assert.equal((await request("GET", "/v1/crews", device)).status, 500);
});

test("a device past its budget leaves no trace of its refused request", async () => {
  const { device } = await signIn("idle");
  const lastUsed = async () =>
    (await db.prepare("SELECT last_used_at FROM devices WHERE device_id = 'device-idle'").first())?.last_used_at;
  assert.deepEqual(await statusesOf(2, whoami(device)), { 200: 2 });
  await db.prepare("UPDATE devices SET last_used_at = 1 WHERE device_id = 'device-idle'").run();
  assert.deepEqual([(await whoami(device)()).status, (await callTool(device)()).status], [429, 200]);
  assert.ok(Number(await lastUsed()) > 1);
  await db.prepare("UPDATE devices SET last_used_at = 1 WHERE device_id = 'device-idle'").run();
  assert.deepEqual([(await whoami(device)()).status, await lastUsed()], [429, 1]);
});

test("a forged connector delivery spends the budget of its address, and the connector's own deliveries get through", async (t) => {
  const tenantId = "00000000-0000-4000-8000-000000000001";
  await signIn(tenantId);
  const source = createServer((_, outgoing) => outgoing.end(JSON.stringify({ events: [] })));
  t.after(() => source.close());
  await new Promise<void>((resolve) => source.listen(0, "127.0.0.1", resolve));
  const { port } = source.address() as AddressInfo;
  const secret = `whsec_${randomBytes(24).toString("base64")}`;
  const [key] = await inTenant(tenantId, "SELECT wrapped FROM data_keys");
  const dataKey = await keyStoreOf({ SECRETS_KEK }).unwrap(String(key?.wrapped));
  for (const statement of [
    `INSERT INTO connector_names VALUES ('${NONE}', 'recall', 1, 1)`,
    `INSERT INTO static_connectors VALUES ('${NONE}', 'http://127.0.0.1:${port}/mcp')`,
    `INSERT INTO static_connector_tokens VALUES ('${NONE}', '${await seal(dataKey, "token", `connector/${NONE}/credential`)}', 1)`,
    `INSERT INTO recall_webhooks VALUES ('${NONE}', 'http://127.0.0.1:${port}', 'account', 'hook', '${secret}', 0)`,
  ])
    await inTenant(tenantId, statement);
  const now = await pass(0);
  const deliverFrom = (address: string, signature: string) =>
    postFrom(address, `/v1/recall/webhook/${tenantId}/${NONE}`, {
      "webhook-id": "delivery",
      "webhook-timestamp": String(Math.floor(now / 1000)),
      "webhook-signature": signature,
    });
  const signature = new Webhook(secret).sign("delivery", new Date(now), "{}");
  const forged = () => deliverFrom("127.0.0.4", "v1,none");
  assert.deepEqual([await forged(), await forged(), await forged(), await forged()], [401, 401, 429, 429]);
  const delivered = () => deliverFrom("127.0.0.4", signature);
  assert.deepEqual([await delivered(), await delivered(), await delivered()], [204, 204, 429]);
  const address = { endpoint: "NoClient", clientKind: "Address", clientId: "127.0.0.4" };
  const connector = { endpoint: "Webhooks", tenantId, clientKind: "Webhook", clientId: `connector ${NONE}` };
  assert.deepEqual(linesOf("RequestRefused"), [address, address, connector]);
});

test("a GitHub delivery counts for its App installation, and a forged one for its address", async () => {
  await signIn("hooked");
  await connectGitHub("hooked");
  const deliver = (installation: number, right = true) => {
    const body = JSON.stringify({
      installation: { id: installation },
      repository: { html_url: "https://github.com/local-user/sandbox" },
    });
    const signature = createHmac("sha256", right ? webhookSecret : "wrong")
      .update(body)
      .digest("hex");
    return fetch(new URL("/github/webhook", origin), {
      method: "POST",
      headers: { "x-github-event": "status", "x-github-delivery": "d", "x-hub-signature-256": `sha256=${signature}` },
      body,
    });
  };
  assert.deepEqual(await statusesOf(3, () => deliver(INSTALLATION, false)), { 403: 2, 429: 1 });
  assert.deepEqual(await statusesOf(3, () => deliver(INSTALLATION)), { 204: 2, 429: 1 });
  assert.equal((await deliver(INSTALLATION + 1)).status, 204);
  assert.deepEqual(linesOf("RequestRefused"), [
    { endpoint: "NoClient", clientKind: "Address", clientId: "127.0.0.1" },
    {
      endpoint: "Webhooks",
      tenantId: "hooked",
      clientKind: "Webhook",
      clientId: `GitHub installation ${INSTALLATION}`,
    },
  ]);
});

test("a host past its budget at the supervisor API is refused, and another host works on", async () => {
  const send = (hostId: string, signed = true) => messageFrom(hostId, "192.0.2.1", signed);
  assert.deepEqual([await send("prodesk"), await send("prodesk"), await send("prodesk")], [422, 422, 429]);
  assert.deepEqual(linesOf("RequestRefused"), [
    { endpoint: "SupervisorApi", tenantId: "hosts", clientKind: "Host", clientId: "prodesk" },
  ]);
  assert.deepEqual([await send("prodesk", false), await send("prodesk", false)], [401, 401]);
  assert.deepEqual([await send("prodesk", false), await send("tumpel-host")], [429, 422]);
});

test("an address past the ceiling is refused at both Workers before its device or host is looked up", async (t) => {
  const { device } = await signIn("flooding");
  const readAs = (address: string) => postFrom(address, "/v1/whoami", { authorization: `Bearer ${device}` }, "GET");
  await Promise.all(Array.from({ length: CEILING }, () => postFrom("127.0.0.5", "/nowhere")));
  harness.clearLogs();
  for (const table of ["devices", "hosts"]) await db.prepare(`ALTER TABLE ${table} RENAME TO away_${table}`).run();
  t.after(async () => {
    for (const table of ["devices", "hosts"]) await db.prepare(`ALTER TABLE away_${table} RENAME TO ${table}`).run();
  });
  assert.equal(await readAs("127.0.0.6"), 500);
  await assert.rejects(messageFrom("tumpel-host", "127.0.0.6"), /from "hosts"/);
  assert.deepEqual([await readAs("127.0.0.5"), await messageFrom("tumpel-host", "127.0.0.5")], [429, 429]);
  const line = { endpoint: "NoClient", clientKind: "Address", clientId: "127.0.0.5" };
  assert.deepEqual(linesOf("RequestRefused"), [line, line]);
});
