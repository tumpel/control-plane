import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { TenantApiProtocol } from "@tumpel/schemas";
import { createTestHarness, unstable_readConfig } from "wrangler";
import { type Channel, dial, type HostMessage } from "../../control-plane-test/test/channel.ts";
import { CLAUDE_CODE_VERSION } from "../src/harness-catalog.ts";
import { CURRENT_RELEASE_KEY } from "../src/releases.ts";
import { emptySessionDetails, emptyTurnDetails } from "../src/tenant-records.ts";
import { localRelease } from "./release.ts";

type LocalEnv = {
  DB: { prepare(query: string): { run(): Promise<unknown> } };
  TENANT: {
    getByName(name: string): {
      handle(request: object): Promise<object>;
      failNextLines(failure: "Reset" | "Depth"): Promise<void>;
    };
  };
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

const storeTurn = async (id: string, hostId: string, memoryMib: number): Promise<void> => {
  const details = { ...SESSION_DETAILS, newestTurnId: id, openTurnIds: [id] };
  await store(
    `INSERT INTO session_records (session_id, is_open, state, entered_at, principal_id, persona_id, repository, harness, harness_version,
       model, host_id, box_id, box_memory_mib, box_disk_mib, last_turn_id, last_turn_state, last_turn_at, created_at, updated_at, details)
     VALUES ('${id}', 1, 'Running', 1, 'principal', 'persona', 'https://github.com/a/b', 'ClaudeCode', '1',
       'model', '${hostId}', '${id}', ${memoryMib}, 1024, '${id}', 'Open', 1, 1, 1, '${JSON.stringify(details)}')`,
  );
  await store(
    `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details)
     VALUES ('${id}', '${id}', 1, 'Running', 'Working', 1, '${hostId}', '${id}', 1, 1, 'prompt', '${JSON.stringify(TURN_DETAILS)}')`,
  );
};

const call = async (operation: string, input: object): Promise<object> => {
  const request = { tenantApiVersion: TenantApiProtocol.Version, operation, input: { tenantId: "tenant", ...input } };
  const answer = await env.TENANT.getByName("tenant").handle(request);
  assert.ok("result" in answer, JSON.stringify(answer));
  return answer.result as object;
};

const enrol = async (hostId: string): Promise<void> => {
  await env.DB.prepare(
    `INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, memory_oversubscription_percent, created_at, updated_at)
     VALUES ('${hostId}', 'tenant', '${hostId}', 'Enrolled', 'Amd64', 8, 68719476736, '${publicKey}', '1', 0, 1, 1)`,
  ).run();
  const host = await worker.getDurableObjectStorage("HOST", { name: hostId });
  await host.exec(`INSERT INTO host (host_id, public_key, revoked) VALUES ('${hostId}', '${publicKey}', 0)`);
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
    `INSERT INTO personas (persona_id, tenant_id, name, harness, tumpel_mcp, box_memory_mib, box_disk_mib, created_at, updated_at)
     VALUES ('persona', 'tenant', 'persona', 'ClaudeCode', 0, 1500, 1024, 1, 1)`,
  );
  await store(
    "INSERT INTO persona_secret_sets (persona_id, secret_set_id) SELECT 'persona', secret_set_id FROM secret_sets",
  );
  for (const hostId of HOSTS) await enrol(hostId);
});

after(() => harness.close());

const claimOffers = async (channel: Channel, claimed: () => void): Promise<void> => {
  for (;;) {
    const { turnId, boxId } = await channel.next("TurnOffer");
    await channel.send({ type: "TurnClaim", turnId, boxId });
    await channel.next("TurnClaimed");
    claimed();
  }
};

const linesOf = async (turnId: string): Promise<number> => {
  const { turn } = (await call("getTurn", { turnId })) as { turn: { lineCount: number } };
  return turn.lineCount;
};

test("two hosts that free room at once start every queued session and keep every transcript line", async (t) => {
  const channels = new Map<string, Channel>();
  for (const hostId of HOSTS) {
    await storeTurn(`full-${hostId}`, hostId, 16_000);
    await storeTurn(`talking-${hostId}`, hostId, 64);
    const channel = dial({ origin, hostId, key: keys.privateKey, boxCapacity: QUEUED });
    t.after(channel.close);
    await channel.welcome;
    const held = [`full-${hostId}`, `talking-${hostId}`];
    await channel.beat({ sessionIds: held, turnIds: held });
    channels.set(hostId, channel);
  }
  for (let at = 0; at < QUEUED; at += 1)
    await call("startSession", {
      input: {
        principalId: "principal",
        startedBy: { kind: "Person", principalId: "principal" },
        hosts: [],
        harness: "ClaudeCode",
        harnessVersion: CLAUDE_CODE_VERSION,
        endpoint: "http://api.localhost",
        start: { personaId: "persona", repository: "https://github.com/a/b", model: "haiku", prompt: "prompt" },
      },
      now: 10 + at,
    });
  assert.deepEqual(await store("SELECT count(*) AS queued FROM queued_starts"), [{ queued: QUEUED }]);

  const started = Promise.withResolvers<void>();
  let claims = 0;
  const claimed = (): void => {
    claims += 1;
    if (claims === QUEUED) started.resolve();
  };
  await Promise.all([
    started.promise,
    ...[...channels].flatMap(([hostId, channel]) => [
      Promise.race([claimOffers(channel, claimed), started.promise]),
      channel.send({ type: "BoxGone", sessionId: `full-${hostId}`, boxId: `full-${hostId}` }),
      ...Array.from({ length: LINES }, (_, at) =>
        channel.send({ type: "TurnLines", turnId: `talking-${hostId}`, firstLineSeq: at + 1, lines: ["{}"] }),
      ),
    ]),
  ]);

  assert.deepEqual(
    await store("SELECT state, count(*) AS turns FROM turn_records WHERE turn_id NOT LIKE 'full-%' GROUP BY state"),
    [{ state: "Running", turns: QUEUED + HOSTS.length }],
  );
  for (const hostId of HOSTS) assert.equal(await linesOf(`talking-${hostId}`), LINES);
});

for (const failure of ["Reset", "Depth"] as const) {
  test(`a host sends lines again after a ${failure} failure, and the turn keeps every line`, async (t) => {
    const hostId = `resending-${failure}`.toLowerCase();
    const turnId = `turn-${failure}`.toLowerCase();
    await enrol(hostId);
    await storeTurn(turnId, hostId, 64);
    const held = { sessionIds: [turnId], turnIds: [turnId] };
    const lines = [1, 2, 3].map(
      (firstLineSeq): HostMessage => ({ type: "TurnLines", turnId, firstLineSeq, lines: ["{}"] }),
    );

    const broken = dial({ origin, hostId, key: keys.privateKey });
    await broken.welcome;
    await broken.beat(held);
    await env.TENANT.getByName("tenant").failNextLines(failure);
    for (const line of lines) void broken.send(line);
    await broken.closed;

    const again = dial({ origin, hostId, key: keys.privateKey, received: broken.received() });
    t.after(again.close);
    await again.welcome;
    await again.beat(held);
    await Promise.all(lines.map(again.send));
    assert.equal(await linesOf(turnId), lines.length);
  });
}
