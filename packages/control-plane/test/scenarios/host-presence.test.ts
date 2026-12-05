import assert from "node:assert/strict";
import { test } from "node:test";
import { HostSchema } from "@tumpel/schemas";
import { z } from "zod";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { SETTINGS, World } from "./harness/world.ts";

const GRACE_MS = SETTINGS.heartbeatDeadlineSeconds * 1000;
const HEARTBEAT_MS = 10_000;
const BEFORE_PRESENCE = z.object({ connection: z.unknown(), boxCapacity: z.unknown(), frames: z.unknown() });

const INSTRUMENTS = [
  { metric: "host.load.1m", unit: "1", kind: "Sample" as const, description: "Load average over one minute" },
  { metric: "host.memory.available", unit: "MiB", kind: "Sample" as const, description: "Available memory" },
];

test("an idle host whose load and free memory move calls neither the tenant nor the metrics store, and its samples still land", async (t) => {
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

test("an idle host whose free disk drifts by a few MiB above its floor calls the tenant on none of ten beats", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: 44 });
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

test("a held-set change forwards that beat and one more, and the turn the host dropped fails", async (t) => {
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

  await host.beats({ heldTurnIds: [] });
  await host.beats({ heldTurnIds: [] });
  assert.equal(heartbeats.mock.callCount(), 2);
});

test("a silent host goes Degraded through its channel alarm and reads Online again on its next beat", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.quiet();
  const gone = t.mock.method(world.tenantOperations(), "hostGone");
  const read = async () =>
    HostSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/hosts/${host.hostId}`)).json());

  await world.passes(GRACE_MS - 1_000);
  assert.equal(gone.mock.callCount(), 0);
  assert.equal((await read()).presence, "Online");

  await world.passes(2_000);
  assert.equal(gone.mock.callCount(), 1);
  assert.equal((await read()).presence, "Degraded");
  assert.equal(world.tenantSql().exec("SELECT present FROM host_reports").one().present, 0);

  await host.beats();
  assert.equal((await read()).presence, "Online");
});

test("a host that reconnects inside the grace stays Online and its old deadline never fires", async (t) => {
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

test("a socket the previous host channel accepted arms the deadline and forwards on its first beat", async (t) => {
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
