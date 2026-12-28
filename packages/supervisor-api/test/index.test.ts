import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestHarness, type TestHarness } from "wrangler";

const SUPERVISOR_API = "tumpel-supervisor-api-dev";
const CONTROL_PLANE = "tumpel-control-plane-dev";
const MINUTE_MS = 60_000;

interface Statement {
  bind(...values: unknown[]): Statement;
  run(): Promise<unknown>;
}

interface Env {
  DB: { prepare(query: string): Statement };
  HOST_ORDERS: {
    getByName(hostId: string): { order(hostId: string, order: unknown, answerBy: string): Promise<{ type: string }> };
  };
}

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const strangerKey = generateKeyPairSync("ed25519").privateKey;
let harness: TestHarness;
let origin: URL;
let env: Env;

before(async () => {
  harness = createTestHarness({
    root: fileURLToPath(new URL("..", import.meta.url)),
    workers: [
      { configPath: "wrangler.jsonc", env: "dev" },
      {
        configPath: "../control-plane/wrangler.jsonc",
        env: "dev",
        vars: { DASHBOARD_ORIGIN: "http://dashboard.localhost" },
      },
    ],
  });
  origin = (await harness.listen()).url;
  await harness.getWorker(SUPERVISOR_API).applyD1Migrations("DB");
  env = await harness.getWorker<Env>(SUPERVISOR_API).getEnv();
  await env.DB.prepare("INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('t', 't', 1, 1)").run();
  const key = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
  for (const [hostId, state] of [
    ["host", "Enrolled"],
    ["revoked", "Revoked"],
  ]) {
    await env.DB.prepare(
      "INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at) VALUES (?1, 't', ?1, ?2, 'Amd64', 1, 1, ?3, 'v', 1, 1)",
    )
      .bind(hostId, state, key)
      .run();
  }
});

after(() => harness?.close());

test("the supervisor API gives the control plane's own answer, and only to a host's requests", async () => {
  const answersAt = async (worker: string, path: string) => {
    const response = await harness.getWorker(worker).fetch(path);
    return { status: response.status, body: await response.text() };
  };
  const release = await answersAt(SUPERVISOR_API, "/v1/releases/current");
  assert.deepEqual(release, await answersAt(CONTROL_PLANE, "/v1/releases/current"));
  assert.equal(JSON.parse(release.body).code, "NoRelease");

  assert.equal((await answersAt(CONTROL_PLANE, "/healthz")).status, 200);
  const refused = await answersAt(SUPERVISOR_API, "/healthz");
  assert.equal(refused.status, 404);
  assert.equal(JSON.parse(refused.body).code, "NotFound");
});

const signed = (method: string, path: string, key: KeyObject = privateKey, signedAt = Date.now(), body = "") => {
  const at = new Date(signedAt).toISOString();
  const digest = createHash("sha256").update(body).digest("hex");
  const parts = ["tumpel-host-request-v1", method, path, at, digest].join("\0");
  return { "tumpel-signed-at": at, "tumpel-signature": sign(null, Buffer.from(parts), key).toString("base64") };
};

const connect = async (): Promise<WebSocket> => {
  const path = "/v1/hosts/host/orders";
  const socket = new WebSocket(new URL(path, origin), { headers: signed("GET", path) });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve);
    socket.addEventListener("error", reject);
  });
  return socket;
};

test("only a fresh signature by the key of a host that still counts opens its orders", async () => {
  const refusalOf = async (hostId: string, headers: (path: string) => Record<string, string>) => {
    const path = `/v1/hosts/${hostId}/orders`;
    const response = await harness.getWorker(SUPERVISOR_API).fetch(path, { headers: headers(path) });
    const { code }: { code: string } = JSON.parse(await response.text());
    return [response.status, code];
  };
  const sixMinutesAgo = Date.now() - 6 * MINUTE_MS;
  assert.deepEqual(await refusalOf("host", (path) => signed("GET", path, strangerKey)), [401, "BadSignature"]);
  assert.deepEqual(await refusalOf("host", () => signed("GET", "/v1/hosts/revoked/orders")), [401, "BadSignature"]);
  assert.deepEqual(await refusalOf("host", (path) => signed("GET", path, privateKey, sixMinutesAgo)), [
    401,
    "ClockSkew",
  ]);
  assert.deepEqual(await refusalOf("host", () => ({})), [401, "ClockSkew"]);
  assert.deepEqual(await refusalOf("revoked", (path) => signed("GET", path)), [403, "HostRevoked"]);
  assert.deepEqual(await refusalOf("unknown", (path) => signed("GET", path)), [404, "NotFound"]);
});

test("an order goes to the newest connection once and gets the host's answer, or none in time", async () => {
  const orders = env.HOST_ORDERS.getByName("host");
  const give = (milliseconds: number) =>
    orders.order("host", { type: "TurnStop", turnIds: ["turn"] }, new Date(Date.now() + milliseconds).toISOString());
  assert.equal((await give(3000)).type, "OrderUnanswered");

  const older = await connect();
  const replaced = new Promise((resolve) => older.addEventListener("close", ({ code }) => resolve(code)));
  const socket = await connect();
  assert.equal(await replaced, 4409);

  const received: { orderId: string; order: { type: string } }[] = [];
  let answers = true;
  socket.addEventListener("message", ({ data }) => {
    const order = JSON.parse(String(data));
    received.push(order);
    if (answers) socket.send(JSON.stringify({ type: "OrderTaken", orderId: order.orderId }));
  });
  assert.equal((await give(3000)).type, "OrderTaken");
  assert.equal((await give(-1)).type, "OrderUnanswered");
  answers = false;
  assert.equal((await give(200)).type, "OrderUnanswered");
  assert.deepEqual(
    received.map(({ order }) => order.type),
    ["TurnStop", "TurnStop"],
  );
  socket.close();
});
