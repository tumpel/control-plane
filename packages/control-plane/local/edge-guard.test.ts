import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { request as send } from "node:http";
import { after, test } from "node:test";
import { INSTALLATION, openWorker, statusesOf } from "./signed-in.ts";

const EDGE_LIMIT = 2;
const { harness, origin, webhookSecret, runTurn, signIn, request, connectGitHub } = await openWorker(EDGE_LIMIT);

const postFrom = (localAddress: string, path: string): Promise<number | undefined> =>
  new Promise((resolve, reject) => {
    send(new URL(path, origin), { method: "POST", localAddress }, (answer) => {
      answer.resume();
      resolve(answer.statusCode);
    })
      .on("error", reject)
      .end("{}");
  });

after(() => harness.close());

test("the edge guard counts a sign-up by the network address it comes from", async () => {
  const signUp = (address: string) => postFrom(address, "/v1/tenants");
  assert.deepEqual([await signUp("127.0.0.2"), await signUp("127.0.0.2")], [401, 401]);
  assert.equal(await signUp("127.0.0.2"), 429);
  assert.equal(await signUp("127.0.0.3"), 401);
});

test("the edge guard counts a connector delivery by its webhook URL", async () => {
  const deliver = (connector: string) => postFrom("127.0.0.4", `/v1/recall/webhook/tenant/${connector}`);
  assert.deepEqual([await deliver("one"), await deliver("one"), await deliver("one")], [401, 401, 429]);
  assert.equal(await deliver("two"), 401);
});

test("the edge guard counts two sessions behind one address apart, and an MCP call once", async () => {
  const { session } = await signIn("shared");
  const other = await runTurn("shared", "b");
  const whoami = (token: string) => () => request("GET", "/v1/whoami", token);
  const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tumpel_whoami", arguments: {} } };
  assert.equal((await request("POST", "/mcp", session, call)).status, 200);
  assert.deepEqual(await statusesOf(2, whoami(session)), { 200: 1, 429: 1 });
  assert.deepEqual(await statusesOf(2, whoami(other)), { 200: 2 });
});

test("the edge guard counts a GitHub delivery by its App installation once its signature is right", async () => {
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
  assert.deepEqual(await statusesOf(3, () => deliver(INSTALLATION, false)), { 403: 3 });
  assert.deepEqual(await statusesOf(3, () => deliver(INSTALLATION)), { 204: 2, 429: 1 });
  assert.equal((await deliver(INSTALLATION + 1)).status, 204);
});
