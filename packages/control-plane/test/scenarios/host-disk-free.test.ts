import assert from "node:assert/strict";
import { test } from "node:test";
import { CloseCode, ReportedHostUsageSchema } from "@tumpel/schemas";
import { CHANNEL_PROTOCOL_NEWEST } from "../../src/channel/protocol.ts";
import { World } from "./harness/world.ts";

const reported = async (world: World, hostId: string) => {
  const response = await world.fetch(world.owner, "GET", "/v1/hosts/usage");
  assert.equal(response.status, 200, await response.clone().text());
  const usage = ReportedHostUsageSchema.array()
    .parse(await response.json())
    .find((row) => row.hostId === hostId);
  assert.ok(usage, `host ${hostId} has no reported usage`);
  return { memoryHeldMib: usage.memoryHeldMib, diskFree: usage.diskFree };
};

type Gated = {
  hello(...args: unknown[]): Promise<void>;
  heartbeat(...args: unknown[]): Promise<void>;
  revoke(reason: string): Promise<void>;
  webSocketMessage(socket: unknown, data: unknown): Promise<void>;
};

const HELD_GIVE_UP_MS = 5_000;
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;

const within = async (what: string, reached: Promise<void>): Promise<void> => {
  let timer: ReturnType<typeof realSetTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = realSetTimeout(
      () => reject(new Error(`gave up after ${HELD_GIVE_UP_MS} ms waiting for ${what}`)),
      HELD_GIVE_UP_MS,
    );
  });
  try {
    await Promise.race([reached, deadline]);
  } finally {
    realClearTimeout(timer);
  }
};

const storedRows = (world: World): number =>
  world.tenantSql().exec("SELECT host_id FROM host_disk_free").toArray().length;

test("a host's free disk reads back after Hello and Heartbeat, and revoke removes it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", {
    protocolVersion: CHANNEL_PROTOCOL_NEWEST,
    diskRoom: { diskAvailableMib: 120_000, diskFloorMib: 47_628 },
  });
  host.quiet();
  assert.deepEqual((await reported(world, host.hostId)).diskFree, {
    state: "Reported",
    diskAvailableMib: 120_000,
    diskFloorMib: 47_628,
  });

  host.report({ memoryHeldMib: 2048 }, { diskAvailableMib: 90_000, diskFloorMib: 47_628 });
  await world.settle();
  assert.deepEqual((await reported(world, host.hostId)).diskFree, {
    state: "Reported",
    diskAvailableMib: 90_000,
    diskFloorMib: 47_628,
  });

  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200, await revoked.clone().text());
  await world.settle();
  assert.equal(storedRows(world), 0);
});

test("a Hello past verification when revoke starts finishes first, the frame queued behind it is refused, and revoke removes the report and free disk", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  host.quiet();
  const channel = world.hostChannel(host.hostId) as unknown as Gated;
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const arrived = Promise.withResolvers<void>();
  const revoking = Promise.withResolvers<void>();
  const hello = channel.hello.bind(channel);
  const message = channel.webSocketMessage.bind(channel);
  const revoke = channel.revoke.bind(channel);
  t.mock.method(channel, "hello", async (...args: unknown[]) => {
    entered.resolve();
    await held.promise;
    return hello(...args);
  });
  t.mock.method(channel, "webSocketMessage", (socket: unknown, data: unknown) => {
    if (String(data).includes('"type":"Heartbeat"')) arrived.resolve();
    return message(socket, data);
  });
  t.mock.method(channel, "revoke", (reason: string) => {
    revoking.resolve();
    return revoke(reason);
  });
  const beats = t.mock.method(channel, "heartbeat");

  const reconnecting = world.reconnect(host, { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  let revoked: Promise<Response>;
  try {
    await within("the Hello to reach the host channel", entered.promise);
    host.report({});
    await within("the old socket's Heartbeat to queue behind the Hello", arrived.promise);
    revoked = world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
    await within("revoke to reach the host channel", revoking.promise);
  } catch (error) {
    host.close();
    void reconnecting.then(
      (side) => side.close(),
      () => undefined,
    );
    throw error;
  } finally {
    held.resolve();
  }
  assert.equal((await revoked).status, 200);
  await reconnecting;
  await world.settle();

  assert.equal(beats.mock.callCount(), 0);
  assert.deepEqual(world.tenantSql().exec("SELECT host_id FROM host_reports").toArray(), []);
  assert.equal(storedRows(world), 0);
});

test("a Heartbeat queued behind a revoke leaves the host's unacknowledged frames in the ledger, and the socket closes revoked", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  host.quiet();
  await world.startSession({ prompt: "hold an unacknowledged offer", tags: [] });
  const offer = host.takeOffer();
  const unacked = () =>
    (
      JSON.parse(
        String(world.hostStorage(host.hostId).sql.exec("SELECT unacked FROM ledger").toArray()[0]?.unacked),
      ) as {
        message: { type: string; turnId?: string };
      }[]
    ).map((frame) => [frame.message.type, frame.message.turnId]);
  assert.deepEqual(unacked(), [["TurnOffer", offer.turnId]]);

  const channel = world.hostChannel(host.hostId) as unknown as Gated;
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const arrived = Promise.withResolvers<void>();
  const revoking = Promise.withResolvers<void>();
  const hello = channel.hello.bind(channel);
  const message = channel.webSocketMessage.bind(channel);
  const revoke = channel.revoke.bind(channel);
  t.mock.method(channel, "hello", async (...args: unknown[]) => {
    entered.resolve();
    await held.promise;
    return hello(...args);
  });
  t.mock.method(channel, "webSocketMessage", (socket: unknown, data: unknown) => {
    if (String(data).includes('"type":"Heartbeat"')) arrived.resolve();
    return message(socket, data);
  });
  t.mock.method(channel, "revoke", (reason: string) => {
    revoking.resolve();
    return revoke(reason);
  });

  const reconnecting = world.reconnect(host, { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  let revoked: Promise<Response>;
  try {
    await within("the Hello to reach the host channel", entered.promise);
    host.report({});
    await within("the old socket's acknowledging Heartbeat to queue behind the Hello", arrived.promise);
    revoked = world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
    await within("revoke to reach the host channel", revoking.promise);
  } catch (error) {
    host.close();
    void reconnecting.then(
      (side) => side.close(),
      () => undefined,
    );
    throw error;
  } finally {
    held.resolve();
  }
  assert.equal((await revoked).status, 200);
  const back = await reconnecting;
  await world.settle();

  assert.deepEqual(unacked(), [["TurnOffer", offer.turnId]]);
  assert.equal((await host.closed()).code, CloseCode.Replaced);
  assert.equal((await back.closed()).code, CloseCode.Revoked);
});

test("a host that advertises a newer channel negotiates down to the newest this control plane speaks and reports its free disk", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", {
    protocolVersion: CHANNEL_PROTOCOL_NEWEST + 1,
    channelProtocolOldest: CHANNEL_PROTOCOL_NEWEST,
  });
  host.quiet();
  host.report({ memoryHeldMib: 4096 }, { diskAvailableMib: 300_000, diskFloorMib: 16_384 });
  await world.settle();

  assert.deepEqual(await reported(world, host.hostId), {
    memoryHeldMib: 4096,
    diskFree: { state: "Reported", diskAvailableMib: 300_000, diskFloorMib: 16_384 },
  });
});

test("the tenant skips duplicate disk writes and stores the changed floor", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: CHANNEL_PROTOCOL_NEWEST });
  host.quiet();
  const beat = async (diskAvailableMib: number, diskFloorMib: number): Promise<number> => {
    const before = world.tenantRowsWritten();
    host.report({}, { diskAvailableMib, diskFloorMib });
    await world.settle();
    return world.tenantRowsWritten() - before;
  };

  await world.passes(1_000);
  assert.equal(await beat(400_000, 16_384), 2, "one upsert of the free disk row");
  await world.passes(1_000);
  assert.equal(await beat(400_000, 16_384), 0);
  await world.passes(1_000);
  assert.ok((await beat(400_000, 20_480)) <= 2);
  assert.deepEqual((await reported(world, host.hostId)).diskFree, {
    state: "Reported",
    diskAvailableMib: 400_000,
    diskFloorMib: 20_480,
  });
});
