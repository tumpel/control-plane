import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { TenantApiProtocol } from "@tumpel/schemas";
import { createTestHarness, unstable_readConfig } from "wrangler";
import { type Channel, dial } from "../../control-plane-test/test/channel.ts";
import { CURRENT_RELEASE_KEY } from "../src/releases.ts";
import { emptySessionDetails, emptyTurnDetails } from "../src/tenant-records.ts";
import { localRelease } from "./release.ts";

type LocalEnv = {
  DB: { prepare(query: string): { run(): Promise<unknown> } };
  TENANT: { getByName(name: string): { handle(request: object): Promise<object> } };
  RELEASES: { put(key: string, value: Uint8Array): Promise<unknown> };
};

const HOSTS = ["one", "two"];
const QUEUED = 16;
const LINES = 20;
const root = fileURLToPath(new URL("..", import.meta.url));
const harness = createTestHarness({
  root,
  workers: [
    {
      config: {
        ...unstable_readConfig({ config: `${root}/wrangler.jsonc` }),
        main: "local/call-depth-worker.ts",
        triggers: { crons: [] },
      },
      vars: { DASHBOARD_ORIGIN: "http://dashboard.localhost" },
      secrets: {
        R2_ACCOUNT_ID: "account",
        R2_ACCESS_KEY_ID: "key",
        R2_SECRET_ACCESS_KEY: "secret",
        RELEASES_ACCESS_KEY_ID: "key",
        RELEASES_SECRET_ACCESS_KEY: "secret",
        SECRETS_KEK: randomBytes(32).toString("base64"),
      },
    },
  ],
});
const worker = harness.getWorker();
const keys = generateKeyPairSync("ed25519");
const publicKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
let env: LocalEnv;
let origin: string;

const store = async (statement: string): Promise<Record<string, unknown>[]> =>
  (await (await worker.getDurableObjectStorage("TENANT", { name: "tenant" })).exec(statement)) as Record<
    string,
    unknown
  >[];

const SESSION_DETAILS = {
  ...emptySessionDetails,
  endpoint: "http://api.localhost",
  modelSource: "Call",
  boxRetention: "Off",
};
const TURN_DETAILS = { ...emptyTurnDetails, model: "model", modelSource: "Call" };

const storeTurn = async (id: string, hostId: string, state: "Running" | "Offered", memoryMib: number, at: number) => {
  const details = { ...SESSION_DETAILS, newestTurnId: id, openTurnIds: [id] };
  await store(
    `INSERT INTO session_records (session_id, is_open, state, entered_at, principal_id, persona_id, repository, harness, harness_version,
       model, host_id, box_id, box_memory_mib, box_disk_mib, last_turn_id, last_turn_state, last_turn_at, created_at, updated_at, details)
     VALUES ('${id}', 1, '${state === "Running" ? "Running" : "Stopped"}', 1, 'principal', 'persona', 'https://github.com/a/b', 'ClaudeCode', '1',
       'model', '${hostId}', '${id}', ${memoryMib}, 1024, '${id}', 'Open', 1, 1, 1, '${JSON.stringify(details)}')`,
  );
  await store(
    `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
     VALUES ('${id}', '${id}', 1, '${state}', '${state === "Running" ? "Working" : "Waiting"}', 1, '${hostId}', '${id}', ${at}, ${at}, 'prompt', '${JSON.stringify(TURN_DETAILS)}')`,
  );
};

const call = async (operation: string, input: object): Promise<object> => {
  const request = { tenantApiVersion: TenantApiProtocol.Version, operation, input: { tenantId: "tenant", ...input } };
  const answer = await env.TENANT.getByName("tenant").handle(request);
  assert.ok("result" in answer, JSON.stringify(answer));
  return answer.result as object;
};

before(async () => {
  origin = (await harness.listen()).url.href;
  await worker.applyD1Migrations("DB");
  env = (await worker.getEnv()) as LocalEnv;
  await env.RELEASES.put(CURRENT_RELEASE_KEY, new TextEncoder().encode(JSON.stringify(localRelease())));
  await env.DB.prepare(
    "INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('tenant', 't', 1, 1)",
  ).run();
  await call("createSecretSet", {
    caller: { kind: "Person", principalId: "principal" },
    secretSet: {
      name: "secrets",
      secrets: [
        { kind: "Variable", name: "CLAUDE_CODE_OAUTH_TOKEN", value: "token" },
        { kind: "Variable", name: "GITHUB_TOKEN", value: "token" },
      ],
    },
    githubUser: { githubUserId: 1, login: "user" },
    now: 1,
  });
  await store(
    `INSERT INTO personas (persona_id, tenant_id, name, harness, tumpel_mcp, created_at, updated_at)
     VALUES ('persona', 'tenant', 'persona', 'ClaudeCode', 0, 1, 1)`,
  );
  await store(
    "INSERT INTO persona_secret_sets (persona_id, secret_set_id) SELECT 'persona', secret_set_id FROM secret_sets",
  );
  for (const hostId of HOSTS) {
    await env.DB.prepare(
      `INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at)
       VALUES ('${hostId}', 'tenant', '${hostId}', 'Enrolled', 'Amd64', 8, 68719476736, '${publicKey}', '1', 1, 1)`,
    ).run();
    const host = await worker.getDurableObjectStorage("HOST", { name: hostId });
    await host.exec(`INSERT INTO host (host_id, public_key, revoked) VALUES ('${hostId}', '${publicKey}', 0)`);
  }
});

after(() => harness.close());

test("two hosts that free room at once start every queued session and keep every transcript line", {
  timeout: 30_000,
}, async (t) => {
  const channels = new Map<string, Channel>();
  for (const hostId of HOSTS) {
    await storeTurn(`full-${hostId}`, hostId, "Running", 14_000, 1);
    await storeTurn(`talking-${hostId}`, hostId, "Running", 64, 1);
    const channel = dial({ origin, hostId, key: keys.privateKey, boxCapacity: QUEUED });
    t.after(channel.close);
    await channel.welcome;
    const held = [`full-${hostId}`, `talking-${hostId}`];
    await channel.beat({ sessionIds: held, turnIds: held });
    channels.set(hostId, channel);
  }
  for (let at = 0; at < QUEUED; at += 1) await storeTurn(`queued-${at}`, "one", "Offered", 1500, 10 + at);

  const talk = async (hostId: string, channel: Channel): Promise<void> => {
    const frames = [channel.send({ type: "BoxGone", sessionId: `full-${hostId}`, boxId: `full-${hostId}` })];
    for (let line = 1; line <= LINES; line += 1)
      frames.push(channel.send({ type: "TurnLines", turnId: `talking-${hostId}`, firstLineSeq: line, lines: ["{}"] }));
    await Promise.all(frames);
  };
  await Promise.all([...channels].map(([hostId, channel]) => talk(hostId, channel)));

  for (const { host_id: hostId } of await store("SELECT host_id FROM turn_records WHERE turn_id LIKE 'queued-%'")) {
    const channel = channels.get(String(hostId));
    assert.ok(channel);
    const { turnId, boxId } = await channel.next("TurnOffer");
    await channel.send({ type: "TurnClaim", turnId, boxId });
    await channel.next("TurnClaimed");
  }
  assert.deepEqual(
    await store("SELECT state, count(*) AS turns FROM turn_records WHERE turn_id LIKE 'queued-%' GROUP BY state"),
    [{ state: "Running", turns: QUEUED }],
  );
  for (const hostId of HOSTS) {
    const { turn } = (await call("getTurn", { turnId: `talking-${hostId}` })) as { turn: { lineCount: number } };
    assert.equal(turn.lineCount, LINES);
  }
});
