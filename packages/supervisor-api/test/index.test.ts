import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestHarness, type TestHarness } from "wrangler";
import { localRelease } from "../../control-plane/local/release.ts";
import { dialSigned } from "../../control-plane-test/test/signed-host.ts";

const SUPERVISOR_API = "tumpel-supervisor-api-dev";
const CONTROL_PLANE = "tumpel-control-plane-dev";
const ORDER_GIVER = "order-giver";
const MINUTE_MS = 60_000;

interface Statement {
  bind(...values: unknown[]): Statement;
  run(): Promise<unknown>;
}

interface Database {
  prepare(query: string): Statement;
}

interface Bucket {
  put(key: string, value: string): Promise<unknown>;
}

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const strangerKey = generateKeyPairSync("ed25519").privateKey;
let harness: TestHarness;
let origin: URL;

before(async () => {
  harness = createTestHarness({
    root: fileURLToPath(new URL("..", import.meta.url)),
    workers: [
      { configPath: "wrangler.jsonc", env: "dev", vars: { SIGNED_HOSTS: ["host", "revoked"] } },
      {
        configPath: "../control-plane/wrangler.jsonc",
        env: "dev",
        vars: { DASHBOARD_ORIGIN: "http://dashboard.localhost" },
        secrets: { SECRETS_KEK: randomBytes(32).toString("base64") },
      },
      { configPath: "../clock/wrangler.jsonc", env: "dev" },
      {
        config: {
          name: ORDER_GIVER,
          main: "test/order-giver.ts",
          compatibility_date: "2026-10-01",
          durable_objects: {
            bindings: [{ name: "HOST_ORDERS", class_name: "HostOrders", script_name: SUPERVISOR_API }],
          },
        },
      },
    ],
  });
  origin = (await harness.listen()).url;
  await harness.getWorker(SUPERVISOR_API).applyD1Migrations("DB");
  const { DB } = await harness.getWorker<{ DB: Database }>(SUPERVISOR_API).getEnv();
  await DB.prepare("INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('t', 't', 1, 1)").run();
  await DB.prepare(
    "INSERT INTO principals (principal_id, email, created_at, updated_at) VALUES ('p', 'p', 1, 1)",
  ).run();
  await DB.prepare(
    "INSERT INTO memberships (tenant_id, principal_id, role, created_at) VALUES ('t', 'p', 'Owner', 1)",
  ).run();
  const key = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
  for (const [hostId, state] of [
    ["host", "Enrolled"],
    ["revoked", "Revoked"],
    ["waits", "Enrolled"],
  ]) {
    await DB.prepare(
      "INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at) VALUES (?1, 't', ?1, ?2, 'Amd64', 1, 1, ?3, 'v', 1, 1)",
    )
      .bind(hostId, state, key)
      .run();
  }
});

after(() => harness?.close());

const answersAt = async (worker: string, path: string, body?: string) => {
  const response = await harness
    .getWorker(worker)
    .fetch(path, body === undefined ? {} : { method: "POST", body, headers: { "content-type": "application/json" } });
  const headers = ["content-type", "cache-control"].map((name) => response.headers.get(name));
  return { status: response.status, headers, body: await response.text() };
};

test("the current release reads the same at both addresses, and nothing but a host's requests is served", async () => {
  const { RELEASES } = await harness.getWorker<{ RELEASES: Bucket }>(SUPERVISOR_API).getEnv();
  const releaseAtBoth = async () => {
    const release = await answersAt(SUPERVISOR_API, "/v1/releases/current");
    assert.deepEqual(release, await answersAt(CONTROL_PLANE, "/v1/releases/current"));
    return release;
  };
  assert.equal(JSON.parse((await releaseAtBoth()).body).code, "NoRelease");
  await RELEASES.put("current.json", "{}");
  assert.equal(JSON.parse((await releaseAtBoth()).body).code, "ReleaseUnreadable");
  const published = JSON.stringify(localRelease(), null, 1);
  await RELEASES.put("current.json", published);
  assert.equal((await releaseAtBoth()).body, published);

  assert.equal((await answersAt(CONTROL_PLANE, "/healthz")).status, 200);
  const refused = await answersAt(SUPERVISOR_API, "/healthz");
  assert.equal(refused.status, 404);
  assert.equal(JSON.parse(refused.body).code, "NotFound");
});

test("enrolling gives the same host and the same refusals at both addresses", async () => {
  const { DB } = await harness.getWorker<{ DB: Database }>(SUPERVISOR_API).getEnv();
  const mint = async (expiresAt: number): Promise<string> => {
    const token = randomBytes(32).toString("base64url");
    await DB.prepare(
      "INSERT INTO enrolment_tokens (enrolment_token_id, token_sha256, tenant_id, principal_id, state, expires_at, created_at, updated_at) VALUES (?1, ?2, 't', 'p', 'Unused', ?3, 1, 1)",
    )
      .bind(token, createHash("sha256").update(token).digest("hex"), expiresAt)
      .run();
    return token;
  };
  const later = Date.now() + 10 * MINUTE_MS;
  const [here, there, late] = [await mint(later), await mint(later), await mint(1)];
  const enrolAt = (worker: string, body: string) => answersAt(worker, "/v1/hosts/enrol", body);
  const request = {
    name: "new",
    architecture: "Amd64",
    cpuCount: 2,
    memoryBytes: 1024,
    publicKey: `${"A".repeat(43)}=`,
    supervisorVersion: "v",
    enrolmentToken: here,
  };

  const hostAt = async (worker: string, enrolmentToken: string) => {
    const { body, ...answer } = await enrolAt(worker, JSON.stringify({ ...request, enrolmentToken }));
    const { hostId, createdAt, updatedAt, ...host } = JSON.parse(body);
    assert.ok(hostId && createdAt && updatedAt === createdAt);
    return { ...answer, host };
  };
  const enrolled = await hostAt(SUPERVISOR_API, here);
  assert.deepEqual(enrolled, await hostAt(CONTROL_PLANE, there));
  assert.deepEqual([enrolled.status, enrolled.host.tenantId, enrolled.host.state], [200, "t", "Enrolled"]);

  const refusals = [
    ["{", 400, "InvalidRequest"],
    [JSON.stringify({ ...request, publicKey: "short" }), 400, "InvalidRequest"],
    [JSON.stringify({ ...request, enrolmentToken: "unknown" }), 404, "NotFound"],
    [JSON.stringify({ ...request, enrolmentToken: "A".repeat(43) }), 404, "NotFound"],
    [JSON.stringify({ ...request, enrolmentToken: here }), 410, "EnrolmentTokenSpent"],
    [JSON.stringify({ ...request, enrolmentToken: late }), 410, "EnrolmentTokenExpired"],
    ["x".repeat(4_000_001), 413, "BodyTooLarge"],
  ] as const;
  for (const [body, status, code] of refusals) {
    const refused = await enrolAt(SUPERVISOR_API, body);
    assert.deepEqual(refused, await enrolAt(CONTROL_PLANE, body));
    assert.deepEqual([refused.status, JSON.parse(refused.body).code], [status, code]);
  }
});

const signed = (method: string, path: string, key: KeyObject = privateKey, signedAt = Date.now(), body = "") => {
  const at = new Date(signedAt).toISOString();
  const digest = createHash("sha256").update(body).digest("hex");
  const parts = ["tumpel-host-request-v1", method, path, at, digest].join("\0");
  return { "tumpel-signed-at": at, "tumpel-signature": sign(null, Buffer.from(parts), key).toString("base64") };
};

const connect = async (): Promise<WebSocket> => {
  const path = "/v1/hosts/host/orders";
  const options: unknown = { headers: signed("GET", path) };
  const socket = new WebSocket(new URL(path, origin), options as string[]);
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
  assert.deepEqual(await refusalOf("waits", () => ({})), [404, "NotFound"]);
});

test("a heartbeat gives the version of the current release, and fails when the release has none", async () => {
  const { RELEASES } = await harness.getWorker<{ RELEASES: Bucket }>(SUPERVISOR_API).getEnv();
  await RELEASES.put("current.json", JSON.stringify(localRelease()));
  const host = dialSigned({ origin: origin.href, hostId: "host", key: privateKey });
  await host.welcome;
  assert.equal(host.standing().releaseVersion, localRelease().releaseVersion);
  await RELEASES.put("current.json", "{}");
  await assert.rejects(host.beat({ sessionIds: [], turnIds: [] }), /heartbeat got 500/);
  host.close();
});

test("a body over the limit is refused, with or without its length", async () => {
  const over = "x".repeat(4_000_001);
  for (const body of [over, new Blob([over]).stream()]) {
    const sent: RequestInit & { duplex: "half" } = { method: "POST", body, duplex: "half" };
    const answer = await fetch(new URL("/v1/hosts/host/messages", origin), sent);
    const { detail }: { detail: string } = JSON.parse(await answer.text());
    assert.deepEqual([answer.status, detail], [422, "The body is over 4000000 bytes"]);
  }
});

test("an order goes to the newest connection once and gets the host's answer, or none in time", async () => {
  const give = async (milliseconds: number): Promise<string> => {
    const answerBy = new Date(Date.now() + milliseconds).toISOString();
    const body = JSON.stringify({ hostId: "host", order: { type: "TurnStop", turnIds: ["turn"] }, answerBy });
    const response = await harness.getWorker(ORDER_GIVER).fetch("/", { method: "POST", body });
    const { type }: { type: string } = JSON.parse(await response.text());
    return type;
  };
  assert.equal(await give(3000), "OrderUnanswered");

  await connect();
  const socket = await connect();
  const received: { orderId: string; order: { type: string } }[] = [];
  let answers = true;
  socket.addEventListener("message", ({ data }) => {
    const order = JSON.parse(String(data));
    received.push(order);
    if (answers) socket.send(JSON.stringify({ type: "OrderTaken", orderId: order.orderId }));
  });
  assert.equal(await give(3000), "OrderTaken");
  assert.equal(await give(-1), "OrderUnanswered");
  answers = false;
  assert.equal(await give(200), "OrderUnanswered");
  assert.deepEqual(
    received.map(({ order }) => order.type),
    ["TurnStop", "TurnStop"],
  );
  socket.close();
});
