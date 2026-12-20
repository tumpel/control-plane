import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mock, test } from "node:test";
import { HostSchema, ReleaseRolloutSchema, StartSessionResultSchema } from "@tumpel/schemas";
import { z } from "zod";
import { CHANNEL_PROTOCOL_NEWEST } from "../../src/channel/protocol.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { SETTINGS, World } from "./harness/world.ts";

const GRACE_MS = SETTINGS.heartbeatDeadlineSeconds * 1000;
const HEARTBEAT_MS = 10_000;
const BEFORE_PRESENCE = z.object({ connection: z.unknown(), boxCapacity: z.unknown(), frames: z.unknown() });

const INSTRUMENTS = [
  { metric: "host.load.1m", unit: "1", kind: "Sample" as const, description: "Load average over one minute" },
  { metric: "host.memory.available", unit: "MiB", kind: "Sample" as const, description: "Available memory" },
];

test("the host channel writes idle host samples directly as load and free memory change", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.quiet();
  const sampled = (step: number): void => {
    const at = new Date().toISOString();
    host.measures({
      instruments: INSTRUMENTS,
      samples: [
        { metric: "host.load.1m", at, value: step / 10, dimensions: {} },
        { metric: "host.memory.available", at, value: 30_000 - step, dimensions: {} },
      ],
      turns: [],
    });
    host.report({ ...DEFAULT_USAGE, loadAverage: step / 10, memoryAvailableMib: 30_000 - step });
  };
  for (const step of [1, 2]) {
    await world.passes(HEARTBEAT_MS);
    sampled(step);
    await world.settle();
  }
  const heartbeats = t.mock.method(world.tenantOperations(), "hostHeartbeat");
  const records = t.mock.method(world.tenantMetrics(), "record");
  const points = world.dataPoints.length;

  for (let step = 3; step <= 8; step++) {
    await world.passes(HEARTBEAT_MS);
    sampled(step);
    await world.settle();
  }

  assert.equal(heartbeats.mock.callCount(), 0);
  assert.equal(records.mock.callCount(), 0);
  assert.equal(world.dataPoints.length - points, 12);
});

test("the host channel writes every point of consecutive batches that omit an instrument the catalog already holds", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.quiet();
  const sample = (instruments: typeof INSTRUMENTS): void => {
    const at = new Date().toISOString();
    host.measures({ instruments, samples: [{ metric: "host.load.1m", at, value: 1, dimensions: {} }], turns: [] });
  };
  sample(INSTRUMENTS.slice(0, 1));
  await host.beats();
  const points = world.dataPoints.length;

  for (let beat = 0; beat < 3; beat++) {
    sample([]);
    await host.beats();
  }

  assert.equal(world.dataPoints.length - points, 3);
});

test("a beat whose new metric reaches a metrics store on older code still reaches the tenant and lands its points", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.quiet();
  const store = world.tenantMetrics();
  const record = store.record.bind(store);
  t.mock.method(store, "record", (batch: unknown): void => {
    record(batch);
  });
  const heartbeats = t.mock.method(world.tenantOperations(), "hostHeartbeat");
  const points = world.dataPoints.length;

  host.measures({
    instruments: INSTRUMENTS.slice(0, 1),
    samples: [{ metric: "host.load.1m", at: new Date().toISOString(), value: 1, dimensions: {} }],
    turns: [],
  });
  host.report({ memoryHeldMib: 1024 });
  await world.settle();

  assert.equal(heartbeats.mock.callCount(), 1);
  assert.equal(world.dataPoints.length - points, 1);
});

test("the host channel skips ten tenant calls for small free disk changes above the floor", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  host.quiet();
  for (const step of [0, 1]) {
    await world.passes(HEARTBEAT_MS);
    host.report({}, { diskAvailableMib: 400_000 - step, diskFloorMib: 16_384 });
    await world.settle();
  }
  const heartbeats = t.mock.method(world.tenantOperations(), "hostHeartbeat");

  for (let step = 2; step <= 11; step++) {
    await world.passes(HEARTBEAT_MS);
    host.report({}, { diskAvailableMib: 400_000 - step * 3, diskFloorMib: 16_384 });
    await world.settle();
  }

  assert.equal(heartbeats.mock.callCount(), 0);
});

test("the host channel forwards the heartbeat that omits a running turn and stops once nothing changes", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.hostOnline("host-1");
  host.quiet();
  await world.startSession({ prompt: "run until the host drops it", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.beats({ heldTurnIds: [offer.turnId] });
  await host.beats({ heldTurnIds: [offer.turnId] });
  const heartbeats = t.mock.method(world.tenantOperations(), "hostHeartbeat");

  await host.beats({ heldTurnIds: [offer.turnId] });
  assert.equal(heartbeats.mock.callCount(), 0);

  await host.beats({ heldTurnIds: [] });
  assert.equal(heartbeats.mock.callCount(), 1);
  const turn = await world.turn(offer.turnId);
  assert.equal(turn.state === "Failed" ? turn.reason : turn.state, "HostDropped");

  for (let beat = 0; beat < 4; beat++) await host.beats({ heldTurnIds: [] });
  const settled = heartbeats.mock.callCount();
  await host.beats({ heldTurnIds: [] });
  await host.beats({ heldTurnIds: [] });
  assert.equal(heartbeats.mock.callCount(), settled);
});

test("the tenant requeues and offers again an offer the host acknowledged and never held, after two heartbeats from an idle host", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.hostOnline("host-1");
  host.quiet();
  const holdsNothing = { heldTurnIds: [], heldSessionIds: [] };
  for (let beat = 0; beat < 3; beat++) await host.beats(holdsNothing);
  await world.startSession({ prompt: "offer a turn the host loses", tags: [] });
  const offer = host.takeOffer();

  await host.beats(holdsNothing);
  assert.equal((await world.turn(offer.turnId)).state, "Offered");
  await host.beats(holdsNothing);

  assert.equal((await world.turn(offer.turnId)).state, "Offered");
  assert.equal(host.takeOffer().turnId, offer.turnId);
});

test("a host whose report is absent but recently heard reads Degraded and takes a queued start only once it beats", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.hostOnline("host-1");
  host.quiet();
  world.tenantSql().exec("UPDATE host_reports SET present = 0");
  const read = async () =>
    HostSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/hosts/${host.hostId}`)).json());

  assert.equal((await read()).presence, "Degraded");
  const { started } = StartSessionResultSchema.parse(
    await world.tryStartSession({ prompt: "start on an absent host", tags: [] }),
  );
  assert.ok(started.kind === "Started");
  assert.equal(started.started.session.state, "Queued");
  assert.equal(host.holds("TurnOffer"), false);

  await host.beats();
  assert.equal((await read()).presence, "Online");
  assert.equal(host.takeOffer().turnId, started.started.turn.turnId);
});

test("a host stays Online when it reconnects before the heartbeat deadline", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.quiet();
  const gone = t.mock.method(world.tenantOperations(), "hostGone");

  await world.passes(GRACE_MS / 2);
  await host.closesSocket();
  const back = await world.reconnect(host);
  back.quiet();
  await world.passes(GRACE_MS / 2 + 1_000);

  assert.equal(gone.mock.callCount(), 0);
  const read = HostSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/hosts/${host.hostId}`)).json());
  assert.equal(read.presence, "Online");
});

test("the host channel arms the alarm and forwards the first heartbeat on a socket with an old attachment", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.quiet();
  const storage = world.hostStorage(host.hostId);
  storage.alarmAt = null;
  for (const socket of world.hostChannelSockets(host.hostId)) {
    socket.serializeAttachment(BEFORE_PRESENCE.parse(socket.deserializeAttachment()));
  }
  world.hibernateHostChannel(host.hostId);
  const heartbeats = t.mock.method(world.tenantOperations(), "hostHeartbeat");

  await host.beats();

  assert.equal(heartbeats.mock.callCount(), 1);
  assert.equal(storage.alarmAt, Date.now() + GRACE_MS);
});

test("an absent host queues a start without offering it and leaves the rollout while each tenant read runs 5 ms after its caller", async (t) => {
  const world = await World.open({ vars: { DEPLOYED_COMMIT: "0".repeat(40) } });
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.hostOnline("host-1");
  host.quiet();
  await world.startSession({ prompt: "run until the host vanishes", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.beats();
  await world.passes(GRACE_MS);
  const operations = world.tenantOperations();
  for (const [name, operation] of Object.entries(operations)) {
    t.mock.method(operations, name, (input: never) => {
      mock.timers.tick(5);
      return operation(input);
    });
  }

  const drainToken = randomBytes(32).toString("base64url");
  await world.releases.put("deploy-drain.json", JSON.stringify({ drainToken }));
  const rollout = ReleaseRolloutSchema.parse(
    await (await world.request("/v1/releases/rollout", { headers: { authorization: `Bearer ${drainToken}` } })).json(),
  );
  assert.deepEqual(rollout.hosts, []);
  assert.deepEqual(rollout.channelProtocols, []);
  await world.releases.delete("deploy-drain.json");

  const { started } = StartSessionResultSchema.parse(
    await world.tryStartSession({ prompt: "start on the absent host", tags: [] }),
  );
  assert.ok(started.kind === "Started");
  assert.equal(started.started.session.state, "Queued");
  assert.equal(host.holds("TurnOffer"), false);
});
