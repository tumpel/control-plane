import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ChannelProtocol } from "@tumpel/schemas";
import { createTestHarness, unstable_readConfig } from "wrangler";
import { helloBytes } from "../src/channel/protocol.ts";

type HostStub = {
  raiseWake(): Promise<void>;
  send(message: object): Promise<string>;
};
type LocalEnv = {
  DB: { prepare(query: string): { run(): Promise<unknown> } };
  HOST: { getByName(name: string): HostStub };
};
type Envelope = { type: string; seq: number; nonce: string };
type Channel = {
  next(type: string): Promise<Envelope>;
  beat(heldSessionIds?: string[]): Promise<Envelope>;
  frame(message: object): Promise<Envelope>;
  close(): void;
};

const GRACE_MS = 2000;
const root = fileURLToPath(new URL("..", import.meta.url));
const { TUMPEL_SETTINGS } = unstable_readConfig({ config: `${root}/wrangler.jsonc` }).vars;
const harness = createTestHarness({
  root,
  workers: [
    {
      configPath: "wrangler.jsonc",
      vars: {
        DASHBOARD_ORIGIN: "http://dashboard.localhost",
        TUMPEL_SETTINGS: { ...(TUMPEL_SETTINGS as object), heartbeatDeadlineSeconds: GRACE_MS / 1000 },
      },
      secrets: { SECRETS_KEK: randomBytes(32).toString("base64") },
    },
  ],
});
const worker = harness.getWorker();
const keys = generateKeyPairSync("ed25519");
const publicKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
let env: LocalEnv;
let origin: URL;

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
  const url = new URL(`/v1/hosts/${hostId}/channel`, origin);
  url.protocol = "ws:";
  const socket = new WebSocket(url);
  const inbox: Envelope[] = [];
  let arrived = Promise.withResolvers<void>();
  let sent = 0;
  let cursor = received;
  const report = {
    usage: {
      loadAverage: 0,
      memoryAvailableMib: 16_384,
      memoryBudgetMib: 16_384,
      memoryHeldMib: 0,
      diskBudgetMib: 200_000,
      diskHeldMib: 0,
    },
    diskAvailableMib: 200_000,
    diskFloorMib: 16_384,
    heldTurnIds: [],
  };
  const write = (envelope: object): void => socket.send(JSON.stringify(envelope));
  const next = async (type: string): Promise<Envelope> => {
    const index = inbox.findIndex((envelope) => envelope.type === type);
    const [envelope] = index === -1 ? [] : inbox.splice(index, 1);
    if (envelope !== undefined) return envelope;
    await arrived.promise;
    return next(type);
  };
  socket.addEventListener("message", ({ data }) => {
    const envelope: Envelope = JSON.parse(String(data));
    if (envelope.type === "Frame") cursor = envelope.seq;
    inbox.push(envelope);
    arrived.resolve();
    arrived = Promise.withResolvers<void>();
  });
  const { nonce } = await next("Challenge");
  write({
    type: "Hello",
    hostId,
    protocolVersion: ChannelProtocol.Version,
    supervisorVersion: "1",
    signature: sign(null, helloBytes(nonce, hostId), keys.privateKey).toString("base64"),
    boxCapacity: 2,
    resendFrom: 1,
    received,
    ...report,
  });
  await next("Welcome");
  return {
    next,
    beat: (heldSessionIds = []) => {
      write({
        type: "Heartbeat",
        sentAt: new Date().toISOString(),
        heldSessionIds,
        heldClaudeSetupIds: [],
        ack: cursor,
        telemetry: { instruments: [], samples: [], turns: [] },
        ...report,
      });
      return next("Heartbeat");
    },
    frame: (message) => {
      sent += 1;
      write({ type: "Frame", seq: sent, ack: cursor, message });
      return next("Ack");
    },
    close: () => socket.close(),
  };
};

before(async () => {
  origin = (await harness.listen()).url;
  await worker.applyD1Migrations("DB");
  env = (await worker.getEnv()) as LocalEnv;
  await env.DB.prepare(
    "INSERT INTO tenants (tenant_id, name, created_at, updated_at) VALUES ('tenant', 't', 1, 1)",
  ).run();
});

after(() => harness.close());

test("the host object writes one row per message it sends, and none for a heartbeat, a wake or an acknowledgement", async () => {
  await enrol("rows");
  const host = env.HOST.getByName("rows");
  const channel = await dial("rows");
  await channel.beat();
  const written = async (step: () => Promise<unknown>): Promise<number> => {
    const start = await rowsWritten("rows");
    await step();
    return (await rowsWritten("rows")) - start;
  };

  const heartbeat = await written(() => channel.beat());
  const wake = await written(() => host.raiseWake());
  const message = await written(async () => {
    await host.send({ type: "BoxDiscard", sessionId: "session", boxId: "box" });
    await channel.next("Frame");
  });
  const acknowledgement = await written(() => channel.beat());
  const frame = await written(() => channel.frame({ type: "BoxGone", sessionId: "session", boxId: "box" }));
  assert.deepEqual(
    { heartbeat, wake, message, acknowledgement, frame },
    { heartbeat: 0, wake: 0, message: 1, acknowledgement: 0, frame: 0 },
  );
  channel.close();
});

test("a host that reconnects after a restart receives only the messages it has not acknowledged", async () => {
  await enrol("acked");
  await store(session("archived", "acked", "Archived"));
  const first = await dial("acked");
  await first.beat(["archived"]);
  assert.equal((await first.next("Frame")).seq, 1);
  await first.beat();
  await worker.evictDurableObject("HOST", { name: "acked", webSockets: "close" });

  const second = await dial("acked", 1);
  await second.beat(["archived"]);
  assert.equal((await second.next("Frame")).seq, 2);
  second.close();
});

test("two heartbeats after a wake requeue an offer the host never took", async () => {
  await enrol("wake");
  await store(session("lost", "wake", "Running"));
  const channel = await dial("wake");
  for (let beat = 0; beat < 3; beat += 1) await channel.beat();
  await store(
    `INSERT INTO turns (turn_id, session_id, box_id, prompt, state, line_count, created_at, updated_at, host_id, offer_sent)
     VALUES ('lost', 'lost', 'box', 'prompt', 'Offered', 0, 1, 1, 'wake', 1)`,
  );
  const offer = (): Promise<Record<string, unknown>> =>
    rowsIn("TENANT", "tenant", "SELECT offer_sent, unheld_heartbeats FROM turns WHERE turn_id = 'lost'");

  await channel.beat();
  assert.deepEqual(await offer(), { offer_sent: 1, unheld_heartbeats: 0 });
  await env.HOST.getByName("wake").raiseWake();
  await channel.beat();
  assert.deepEqual(await offer(), { offer_sent: 1, unheld_heartbeats: 1 });
  await channel.beat();
  assert.equal((await offer()).offer_sent, 0);
  channel.close();
});

test("a host stays present while it beats and through a restart, and is gone one grace after its last heartbeat", async () => {
  await enrol("presence");
  const first = await dial("presence");
  for (let beat = 0; beat < 6; beat += 1) {
    await first.beat();
    await setTimeout(GRACE_MS / 4);
  }
  assert.equal(await present("presence"), 1);

  await worker.evictDurableObject("HOST", { name: "presence", webSockets: "close" });
  await setTimeout(GRACE_MS * 0.6);
  assert.equal(await present("presence"), 1);

  const second = await dial("presence");
  await setTimeout(GRACE_MS / 2);
  const heardAt = Date.now();
  await second.beat();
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
