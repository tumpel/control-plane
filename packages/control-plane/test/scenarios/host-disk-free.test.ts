import assert from "node:assert/strict";
import { test } from "node:test";
import { CloseCode, ReportedHostUsageSchema } from "@tumpel/schemas";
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

test("v42 and v43 hosts say Hello and Heartbeat without free disk and read it as not reported", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  for (const protocolVersion of [42, 43]) {
    const host = await world.online(world.owner, `host-${protocolVersion}`, { protocolVersion });
    host.quiet();
    host.report({ memoryHeldMib: 1000 + protocolVersion });
    await world.settle();

    assert.deepEqual(await reported(world, host.hostId), {
      memoryHeldMib: 1000 + protocolVersion,
      diskFree: { state: "NotReported" },
    });
  }
  assert.equal(storedRows(world), 0);
});

test("a v44 host's free disk reads back after Hello and Heartbeat, a Hello on 43 clears it with a replaced v44 Heartbeat queued behind it, a Hello on 44 keeps it past a queued v43 one, and revoke removes it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", {
    protocolVersion: 44,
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

  const channel = world.hostChannel(host.hostId) as unknown as Gated;
  let entered = Promise.withResolvers<void>();
  let held = Promise.withResolvers<void>();
  let arrived = Promise.withResolvers<void>();
  const hello = channel.hello.bind(channel);
  const message = channel.webSocketMessage.bind(channel);
  t.mock.method(channel, "hello", async (...args: unknown[]) => {
    entered.resolve();
    await held.promise;
    return hello(...args);
  });
  t.mock.method(channel, "webSocketMessage", (socket: unknown, data: unknown) => {
    if (String(data).includes('"type":"Heartbeat"')) arrived.resolve();
    return message(socket, data);
  });

  const downgrading = world.reconnect(host, { protocolVersion: 43 });
  try {
    await within("the v43 Hello to reach the host channel", entered.promise);
    host.report({}, { diskAvailableMib: 60_000, diskFloorMib: 40_960 });
    await within("the replaced socket's v44 Heartbeat to queue behind the Hello", arrived.promise);
  } catch (error) {
    host.close();
    void downgrading.then(
      (side) => side.close(),
      () => undefined,
    );
    throw error;
  } finally {
    held.resolve();
  }
  const downgraded = await downgrading;
  downgraded.quiet();
  await world.settle();
  assert.deepEqual((await reported(world, host.hostId)).diskFree, { state: "NotReported" });
  assert.equal(storedRows(world), 0);

  entered = Promise.withResolvers<void>();
  held = Promise.withResolvers<void>();
  arrived = Promise.withResolvers<void>();
  const upgrading = world.reconnect(downgraded, { protocolVersion: 44 });
  try {
    await within("the v44 Hello to reach the host channel", entered.promise);
    downgraded.report({});
    await within("the replaced socket's v43 Heartbeat to queue behind the Hello", arrived.promise);
  } catch (error) {
    downgraded.close();
    void upgrading.then(
      (side) => side.close(),
      () => undefined,
    );
    throw error;
  } finally {
    held.resolve();
  }
  const upgraded = await upgrading;
  upgraded.quiet();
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

test("a v44 Hello past verification when revoke starts finishes first, the frame queued behind it is refused, and revoke removes the report and free disk", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: 44 });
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

  const reconnecting = world.reconnect(host, { protocolVersion: 44 });
  let revoked: Promise<Response>;
  try {
    await within("the v44 Hello to reach the host channel", entered.promise);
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
  const host = await world.online(world.owner, "host-1", { protocolVersion: 44 });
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

  const reconnecting = world.reconnect(host, { protocolVersion: 44 });
  let revoked: Promise<Response>;
  try {
    await within("the v44 Hello to reach the host channel", entered.promise);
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

test("a host that advertises 45 negotiates down to 44 and reports its free disk", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: 45, channelProtocolOldest: 39 });
  host.quiet();
  host.report({ memoryHeldMib: 4096 }, { diskAvailableMib: 300_000, diskFloorMib: 16_384 });
  await world.settle();

  assert.deepEqual(await reported(world, host.hostId), {
    memoryHeldMib: 4096,
    diskFree: { state: "Reported", diskAvailableMib: 300_000, diskFloorMib: 16_384 },
  });
});

test("the tenant skips duplicate v44 disk writes and stores the changed floor", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: 44 });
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
