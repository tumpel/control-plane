import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestHarness, type TestHarness } from "wrangler";
import { dial } from "../../control-plane-test/test/channel.ts";

const CONTROL_PLANE = "tumpel-control-plane-dev";
const HOST_KEYS = generateKeyPairSync("ed25519");
let harness: TestHarness;
let origin: string;

before(async () => {
  harness = createTestHarness({
    root: fileURLToPath(new URL("..", import.meta.url)),
    workers: [
      { configPath: "wrangler.jsonc", env: "dev" },
      {
        configPath: "../control-plane/wrangler.jsonc",
        env: "dev",
        vars: { DASHBOARD_ORIGIN: "http://dashboard.localhost" },
        secrets: { SECRETS_KEK: randomBytes(32).toString("base64") },
      },
    ],
  });
  origin = (await harness.listen()).url.href;
  await harness.getWorker(CONTROL_PLANE).applyD1Migrations("DB");
});

after(() => harness?.close());

test("a host enrols at the supervisor API and its line opens there", async () => {
  const enrolmentToken = randomBytes(32).toString("base64url");
  const { DB } = await harness
    .getWorker<{ DB: { prepare(query: string): { run(): Promise<unknown> } } }>(CONTROL_PLANE)
    .getEnv();
  for (const statement of [
    "INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('tenant', 't', 1, 1)",
    "INSERT INTO principals (principal_id, email, created_at, updated_at) VALUES ('person', 'p@localhost', 1, 1)",
    "INSERT INTO memberships (tenant_id, principal_id, role, created_at) VALUES ('tenant', 'person', 'Owner', 1)",
    `INSERT INTO enrolment_tokens (enrolment_token_id, token_sha256, tenant_id, principal_id, state, expires_at, created_at, updated_at)
     VALUES ('token', '${createHash("sha256").update(enrolmentToken).digest("hex")}', 'tenant', 'person', 'Unused', ${Date.now() + 60_000}, 1, 1)`,
  ])
    await DB.prepare(statement).run();

  const enrolled = await fetch(new URL("/v1/hosts/enrol", origin), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "host",
      architecture: "Amd64",
      cpuCount: 4,
      memoryBytes: 17_179_869_184,
      publicKey: Buffer.from(HOST_KEYS.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64"),
      supervisorVersion: "test",
      enrolmentToken,
    }),
  });
  const host = (await enrolled.json()) as { hostId: string; tenantId: string };
  assert.equal(enrolled.status, 200, JSON.stringify(host));

  const channel = dial({ origin, hostId: host.hostId, key: HOST_KEYS.privateKey });
  assert.equal((await channel.welcome).type, "Welcome");
  channel.close();
});

test("the supervisor API gives the control plane's own answer, and only to a host's requests", async () => {
  const answersAt = async (worker: string, path: string) => {
    const response = await harness.getWorker(worker).fetch(path);
    return { status: response.status, body: await response.text() };
  };
  const release = await answersAt("tumpel-supervisor-api-dev", "/v1/releases/current");
  assert.deepEqual(release, await answersAt(CONTROL_PLANE, "/v1/releases/current"));
  assert.equal(JSON.parse(release.body).code, "NoRelease");

  assert.equal((await answersAt(CONTROL_PLANE, "/healthz")).status, 200);
  const refused = await answersAt("tumpel-supervisor-api-dev", "/healthz");
  assert.equal(refused.status, 404);
  assert.equal(JSON.parse(refused.body).code, "NotFound");
});
