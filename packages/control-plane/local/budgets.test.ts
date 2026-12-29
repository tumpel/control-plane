import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { request as send } from "node:http";
import { after, beforeEach, test } from "node:test";
import { signedHeaders } from "../../control-plane-test/test/signed-host.ts";
import { INSTALLATION, openWorker, statusesOf } from "./signed-in.ts";

const BUDGET = 2;
const TENANT_LIMIT = 3;
const { db, harness, origin, webhookSecret, tenant, signIn, request, connectGitHub } = await openWorker(
  BUDGET,
  {},
  TENANT_LIMIT,
);

const postFrom = (localAddress: string, path: string, headers = {}): Promise<number | undefined> =>
  new Promise((resolve, reject) => {
    send(new URL(path, origin), { method: "POST", localAddress, headers }, (answer) => {
      answer.resume();
      resolve(answer.statusCode);
    })
      .on("error", reject)
      .end("{}");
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

beforeEach(() => harness.clearLogs());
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
  assert.equal((await whoami(device)()).status, 500);
});

test("a delivery counts for its connector or its App installation, and a forged one for its address", async () => {
  await signIn("hooked");
  await connectGitHub("hooked");
  const signed = { "webhook-id": "w", "webhook-timestamp": "1", "webhook-signature": "v1,AAAA" };
  const deliverTo = (connector: string, headers = {}) =>
    postFrom("127.0.0.4", `/v1/recall/webhook/hooked/${connector}`, headers);
  assert.deepEqual([await deliverTo("one", signed), await deliverTo("one", signed)], [401, 401]);
  assert.deepEqual([await deliverTo("one", signed), await deliverTo("two", signed)], [429, 401]);
  assert.deepEqual([await deliverTo("one"), await deliverTo("two"), await deliverTo("three")], [401, 401, 429]);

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
    { endpoint: "Webhooks", tenantId: "hooked", clientKind: "Webhook", clientId: "connector one" },
    { endpoint: "NoClient", clientKind: "Address", clientId: "127.0.0.4" },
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
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
  await signIn("hosts");
  for (const name of ["prodesk", "tumpel-host"])
    await db
      .prepare(
        `INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at)
         VALUES ('${name}', 'hosts', '${name}', 'Enrolled', 'Amd64', 1, 1, '${key}', 'v', 1, 1)`,
      )
      .run();
  const body = "not JSON";
  const FORGED = { "cf-connecting-ip": "192.0.2.1" };
  const sendAs = async (hostId: string, headers?: Record<string, string>): Promise<number> => {
    const path = `/v1/hosts/${hostId}/messages`;
    const sent = { method: "POST", headers: headers ?? signedHeaders(privateKey, "POST", path, body), body };
    return (await harness.getWorker("tumpel-supervisor-api").fetch(path, sent)).status;
  };
  assert.deepEqual([await sendAs("prodesk"), await sendAs("prodesk"), await sendAs("prodesk")], [422, 422, 429]);
  assert.deepEqual(linesOf("RequestRefused"), [
    { endpoint: "SupervisorApi", tenantId: "hosts", clientKind: "Host", clientId: "prodesk" },
  ]);
  assert.deepEqual([await sendAs("prodesk", FORGED), await sendAs("prodesk", FORGED)], [401, 401]);
  assert.deepEqual([await sendAs("prodesk", FORGED), await sendAs("tumpel-host")], [429, 422]);
});
