import assert from "node:assert/strict";
import { test } from "node:test";
import { ReportedHostUsageSchema } from "@tumpel/schemas";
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
  revoke(reason: string): Promise<void>;
  webSocketMessage(socket: unknown, data: unknown): Promise<void>;
};

const withResolvers = () => {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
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

test("a v44 host's free disk reads back after Hello and Heartbeat, a Hello on 43 clears it even with a v44 Heartbeat queued behind it, and revoke removes it", async (t) => {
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
  let entered = withResolvers();
  let held = withResolvers();
  let arrived = withResolvers();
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
  await entered.promise;
  host.report({ memoryHeldMib: 3072 }, { diskAvailableMib: 60_000, diskFloorMib: 47_628 });
  await arrived.promise;
  held.resolve();
  const downgraded = await downgrading;
  downgraded.quiet();
  await world.settle();
  assert.deepEqual(await reported(world, host.hostId), { memoryHeldMib: 3072, diskFree: { state: "NotReported" } });
  assert.equal(storedRows(world), 0);

  entered = withResolvers();
  held = withResolvers();
  arrived = withResolvers();
  const upgrading = world.reconnect(downgraded, { protocolVersion: 44 });
  await entered.promise;
  downgraded.report({ memoryHeldMib: 1024 });
  await arrived.promise;
  held.resolve();
  const upgraded = await upgrading;
  upgraded.quiet();
  await world.settle();
  assert.deepEqual(await reported(world, host.hostId), {
    memoryHeldMib: 1024,
    diskFree: { state: "Reported", diskAvailableMib: 90_000, diskFloorMib: 47_628 },
  });

  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200, await revoked.clone().text());
  await world.settle();
  assert.equal(storedRows(world), 0);
});

test("a v44 Hello past verification when revoke starts finishes first, and revoke then removes its report and free disk", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: 44 });
  host.quiet();
  const channel = world.hostChannel(host.hostId) as unknown as Gated;
  const entered = withResolvers();
  const held = withResolvers();
  const revoking = withResolvers();
  const hello = channel.hello.bind(channel);
  const revoke = channel.revoke.bind(channel);
  t.mock.method(channel, "hello", async (...args: unknown[]) => {
    entered.resolve();
    await held.promise;
    return hello(...args);
  });
  t.mock.method(channel, "revoke", (reason: string) => {
    revoking.resolve();
    return revoke(reason);
  });

  const reconnecting = world.reconnect(host, { protocolVersion: 44 });
  await entered.promise;
  const revoked = world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
  await revoking.promise;
  held.resolve();
  assert.equal((await revoked).status, 200);
  await reconnecting;
  await world.settle();

  assert.deepEqual(world.tenantSql().exec("SELECT host_id FROM host_reports").toArray(), []);
  assert.equal(storedRows(world), 0);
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

test("a v44 heartbeat whose free disk moves writes no tenant row within 30 s, and one whose floor moves writes it", async (t) => {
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
  assert.equal(await beat(400_000, 16_384), 0);
  await world.passes(1_000);
  assert.ok((await beat(400_000, 20_480)) <= 2);
  assert.deepEqual((await reported(world, host.hostId)).diskFree, {
    state: "Reported",
    diskAvailableMib: 400_000,
    diskFloorMib: 20_480,
  });
});
