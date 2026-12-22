import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createTestHarness, unstable_readConfig, type WorkerHandle } from "wrangler";
import { type Channel, dial as dialHost } from "../../control-plane-test/test/channel.ts";

type HostStub = {
  raiseWake(): Promise<void>;
  send(message: object): Promise<string>;
};
type LocalEnv = {
  DB: { prepare(query: string): { run(): Promise<unknown> } };
  HOST: { getByName(name: string): HostStub };
};

const IDLE = { sessionIds: [], turnIds: [] };
const root = fileURLToPath(new URL("..", import.meta.url));
const { TUMPEL_SETTINGS } = unstable_readConfig({ config: `${root}/wrangler.jsonc` }).vars;
const keys = generateKeyPairSync("ed25519");
const publicKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
let worker: WorkerHandle;
let env: LocalEnv;
let origin: string;

const rowsIn = async (object: "HOST" | "TENANT", name: string, query: string): Promise<Record<string, unknown>> => {
  const [row] = await (await worker.getDurableObjectStorage(object, { name })).exec(query);
  return (row ?? {}) as Record<string, unknown>;
};

const rowsWritten = async (hostId: string): Promise<number> =>
  Number((await rowsIn("HOST", hostId, "SELECT total_changes() AS written")).written);

const store = (statement: string): Promise<unknown> => rowsIn("TENANT", "tenant", statement);

const session = (sessionId: string, hostId: string, state: string): string =>
  `INSERT INTO sessions (session_id, principal_id, host_id, box_id, persona_id, repository, harness, harness_version, model, state, last_line_seq, endpoint, created_at, updated_at)
   VALUES ('${sessionId}', 'principal', '${hostId}', 'box', 'persona', 'https://github.com/a/b', 'ClaudeCode', '1', 'model', '${state}', 0, 'http://api.localhost', 1, 1)`;

const present = async (hostId: string): Promise<unknown> =>
  (await rowsIn("TENANT", "tenant", `SELECT present FROM host_reports WHERE host_id = '${hostId}'`)).present;

const enrol = async (hostId: string): Promise<void> => {
  await env.DB.prepare(
    `INSERT INTO hosts (host_id, tenant_id, name, state, architecture, cpu_count, memory_bytes, public_key, supervisor_version, created_at, updated_at)
     VALUES ('${hostId}', 'tenant', '${hostId}', 'Enrolled', 'Amd64', 8, 68719476736, '${publicKey}', '1', 1, 1)`,
  ).run();
  await rowsIn(
    "HOST",
    hostId,
    `INSERT INTO host (host_id, public_key, revoked) VALUES ('${hostId}', '${publicKey}', 0)`,
  );
};

const dial = async (hostId: string, received = 0): Promise<Channel> => {
  const channel = dialHost({ origin, hostId, key: keys.privateKey, received });
  await channel.welcome;
  return channel;
};

const serve = (graceMs: number): void => {
  const harness = createTestHarness({
    root,
    workers: [
      {
        configPath: "wrangler.jsonc",
        vars: {
          DASHBOARD_ORIGIN: "http://dashboard.localhost",
          TUMPEL_SETTINGS: { ...(TUMPEL_SETTINGS as object), heartbeatDeadlineSeconds: graceMs / 1000 },
        },
        secrets: { SECRETS_KEK: randomBytes(32).toString("base64") },
      },
    ],
  });
  before(async () => {
    origin = (await harness.listen()).url.href;
    worker = harness.getWorker();
    await worker.applyD1Migrations("DB");
    env = (await worker.getEnv()) as LocalEnv;
    await env.DB.prepare(
      "INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('tenant', 't', 1, 1)",
    ).run();
  });
  after(() => harness.close());
};

describe("a host channel with a grace of an hour", () => {
  serve(3_600_000);

  test("the host object writes two rows when it sets its alarm on a Hello and one per message it sends, and none for a heartbeat, a wake or an acknowledgement", async () => {
    await enrol("rows");
    await store(session("session", "rows", "Archived"));
    const host = env.HOST.getByName("rows");
    const written = async (step: () => Promise<unknown>): Promise<number> => {
      const start = await rowsWritten("rows");
      await step();
      return (await rowsWritten("rows")) - start;
    };

    let channel: Channel | undefined;
    const hello = await written(async () => {
      channel = await dial("rows");
      await channel.beat(IDLE);
    });
    assert.ok(channel);
    const { beat, next, send, close } = channel;
    const heartbeat = await written(() => beat(IDLE));
    const wake = await written(() => host.raiseWake());
    const message = await written(async () => {
      await host.send({ type: "BoxDiscard", sessionId: "session", boxId: "box" });
      await next("BoxDiscard");
    });
    const acknowledgement = await written(() => beat(IDLE));
    const frame = await written(() => send({ type: "BoxGone", sessionId: "session", boxId: "box" }));
    assert.deepEqual(
      { hello, heartbeat, wake, message, acknowledgement, frame },
      { hello: 2, heartbeat: 0, wake: 0, message: 1, acknowledgement: 0, frame: 0 },
    );
    close();
  });

  test("a host that reconnects after a restart receives only the messages it has not acknowledged", async () => {
    await enrol("acked");
    await store(session("first", "acked", "Archived"));
    await store(session("second", "acked", "Archived"));
    const first = await dial("acked");
    await first.beat({ sessionIds: ["first"], turnIds: [] });
    assert.equal((await first.next("BoxDiscard")).sessionId, "first");
    await first.beat({ sessionIds: ["second"], turnIds: [] });
    await first.next("BoxDiscard");
    await worker.evictDurableObject("HOST", { name: "acked", webSockets: "close" });

    const second = await dial("acked", 1);
    assert.equal((await second.next("BoxDiscard")).sessionId, "second");
    second.close();
  });

  test("two heartbeats after a wake requeue an offer the host never took", async () => {
    await enrol("wake");
    await store(session("lost", "wake", "Running"));
    const channel = await dial("wake");
    for (let beat = 0; beat < 3; beat += 1) await channel.beat(IDLE);
    await store(
      `INSERT INTO turns (turn_id, session_id, box_id, prompt, state, line_count, created_at, updated_at, host_id, offer_sent)
     VALUES ('lost', 'lost', 'box', 'prompt', 'Offered', 0, 1, 1, 'wake', 1)`,
    );
    const offer = (): Promise<Record<string, unknown>> =>
      rowsIn("TENANT", "tenant", "SELECT offer_sent, unheld_heartbeats FROM turns WHERE turn_id = 'lost'");

    await channel.beat(IDLE);
    assert.deepEqual(await offer(), { offer_sent: 1, unheld_heartbeats: 0 });
    await env.HOST.getByName("wake").raiseWake();
    await channel.beat(IDLE);
    assert.deepEqual(await offer(), { offer_sent: 1, unheld_heartbeats: 1 });
    await channel.beat(IDLE);
    assert.equal((await offer()).offer_sent, 0);
    channel.close();
  });
});

describe("a host channel with a grace of two seconds", () => {
  const GRACE_MS = 2000;
  serve(GRACE_MS);

  test("a host stays present while it beats and through a restart, and is gone one grace after its last heartbeat", async () => {
    await enrol("presence");
    const first = await dial("presence");
    for (let beat = 0; beat < 6; beat += 1) {
      await first.beat(IDLE);
      await setTimeout(GRACE_MS / 4);
    }
    assert.equal(await present("presence"), 1);

    await worker.evictDurableObject("HOST", { name: "presence", webSockets: "close" });
    await setTimeout(GRACE_MS * 0.6);
    assert.equal(await present("presence"), 1);

    const second = await dial("presence");
    await setTimeout(GRACE_MS / 2);
    const heardAt = Date.now();
    await second.beat(IDLE);
    second.close();
    await setTimeout(GRACE_MS * 0.75);
    assert.equal(await present("presence"), 1);
    await setTimeout(GRACE_MS * 0.75);
    const report = await rowsIn(
      "TENANT",
      "tenant",
      "SELECT present, heard_at FROM host_reports WHERE host_id = 'presence'",
    );
    assert.equal(report.present, 0);
    assert.ok(Math.abs(Number(report.heard_at) - heardAt) < GRACE_MS / 4);
  });

  test("a host that beats after its alarm was set and loses its socket in a restart keeps a full grace, then is gone", async () => {
    await enrol("lost");
    const channel = await dial("lost");
    await setTimeout(GRACE_MS / 2);
    await channel.beat(IDLE);
    const heardAt = Date.now();
    await worker.evictDurableObject("HOST", { name: "lost", webSockets: "close" });
    await setTimeout(GRACE_MS * 0.75);
    assert.equal(await present("lost"), 1);
    await setTimeout(GRACE_MS * 1.25);
    const report = await rowsIn(
      "TENANT",
      "tenant",
      "SELECT present, heard_at FROM host_reports WHERE host_id = 'lost'",
    );
    assert.equal(report.present, 0);
    assert.ok(Number(report.heard_at) <= heardAt);
  });
});
