import assert from "node:assert/strict";
import { test } from "node:test";
import { ClaudeSetupSchema, ReportedHostUsageSchema, SecretSetSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";

const startSetup = async (world: World, name = "setup"): Promise<Response> => {
  const created = await world.fetch(world.owner, "POST", "/v1/secret-sets", JSON.stringify({ name, secrets: [] }));
  assert.equal(created.status, 200, await created.clone().text());
  const { secretSetId } = SecretSetSchema.parse(await created.json());
  return world.fetch(world.owner, "POST", "/v1/claude-setups", JSON.stringify({ secretSetId }));
};

test("a setup box skips a host whose box memory cannot hold a 4096 MiB box and lands on the host with room", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const small = await world.online(world.owner, "tumpel", {
    usage: { ...DEFAULT_USAGE, memoryBudgetMib: 7864, memoryHeldMib: 4096, memoryAvailableMib: 30_000 },
  });
  const roomy = await world.online(world.owner, "tumpel-host", {
    usage: { ...DEFAULT_USAGE, loadAverage: 4.24, memoryBudgetMib: 36_130, memoryAvailableMib: 20_000 },
  });

  const started = await startSetup(world);

  assert.equal(started.status, 200, await started.clone().text());
  assert.equal(small.holds("ClaudeSetupBoxOffer"), false);
  const { claudeSetupId } = ClaudeSetupSchema.parse(await started.json());
  assert.equal((await roomy.next("ClaudeSetupBoxOffer")).claudeSetupId, claudeSetupId);
});

test("a setup box short of memory evicts an idle Auto box and is offered once the host reports the box gone", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "small", { usage: { ...DEFAULT_USAGE, memoryBudgetMib: 6000 } });
  await world.startSession({ prompt: "keep work on the box", tags: [] });
  const idle = host.takeOffer();
  await host.claims(idle);
  await host.finishes(idle);
  host.report({ memoryHeldMib: 2048 });
  await host.beats();

  const started = await startSetup(world);

  assert.equal(started.status, 200, await started.clone().text());
  const { claudeSetupId } = ClaudeSetupSchema.parse(await started.json());
  assert.deepEqual(host.take("BoxTeardown"), { type: "BoxTeardown", sessionId: idle.sessionId, boxId: idle.boxId });
  assert.equal(host.holds("ClaudeSetupBoxOffer"), false);
  await host.dropsIdleBox(idle);
  assert.equal(host.holds("ClaudeSetupBoxOffer"), false, "the host has not yet reported the evicted box's memory free");

  host.report({ memoryHeldMib: 0 });
  await host.beats();

  assert.equal((await host.next("ClaudeSetupBoxOffer")).claudeSetupId, claudeSetupId);
});

test("a setup box still short of memory once its evicted box is gone fails NoHostOnline, naming the memory", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "small", { usage: { ...DEFAULT_USAGE, memoryBudgetMib: 6000 } });
  await world.startSession({ prompt: "keep work on the box", tags: [] });
  const idle = host.takeOffer();
  await host.claims(idle);
  await host.finishes(idle);
  host.report({ memoryHeldMib: 2048 });
  await host.beats();

  const started = await startSetup(world);
  const { claudeSetupId } = ClaudeSetupSchema.parse(await started.json());
  host.take("BoxTeardown");
  await host.dropsIdleBox(idle);
  await host.beats();

  const read = await world.fetch(world.owner, "GET", `/v1/claude-setups/${claudeSetupId}`);
  const { status } = ClaudeSetupSchema.parse(await read.json());
  assert.equal(host.holds("ClaudeSetupBoxOffer"), false);
  assert.deepEqual(status.state === "Failed" ? [status.reason, status.detail] : [status.state], [
    "NoHostOnline",
    "the idle boxes were asked to make room for the setup, and host small is still short of memory: it has a box memory reservation limit of 6000 MiB, its reported memory budget, and its other boxes reserve 2048 MiB of it, so the setup's box of 4096 MiB does not fit, and no host of your tenant can take it: small has a box memory reservation limit of 6000 MiB, its reported memory budget, its boxes reserve 2048 MiB of it, and the persona's boxes need 4096 MiB; wait for a box to end, or enrol another host, then start the setup again",
  ]);
});

test("a setup box still short of memory once its evicted box is gone moves to another host that has room by then", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const small = await world.online(world.owner, "small", { usage: { ...DEFAULT_USAGE, memoryBudgetMib: 6000 } });
  const busy = await world.online(world.owner, "busy", {
    usage: { ...DEFAULT_USAGE, memoryBudgetMib: 30_000, memoryHeldMib: 28_000 },
  });
  await world.startSession({ prompt: "keep work on the box", tags: [] });
  const idle = small.takeOffer();
  await small.claims(idle);
  await small.finishes(idle);
  small.report({ memoryHeldMib: 2048 });
  await small.beats();

  const started = await startSetup(world);
  const { claudeSetupId } = ClaudeSetupSchema.parse(await started.json());
  small.take("BoxTeardown");
  await small.dropsIdleBox(idle);
  busy.report({ memoryHeldMib: 0 });
  await busy.beats();
  await small.beats();

  assert.equal(small.holds("ClaudeSetupBoxOffer"), false);
  assert.equal((await busy.next("ClaudeSetupBoxOffer")).claudeSetupId, claudeSetupId);
  const read = await world.fetch(world.owner, "GET", `/v1/claude-setups/${claudeSetupId}`);
  assert.deepEqual(ClaudeSetupSchema.parse(await read.json()).status.state, "Starting");
});

test("a second setup started before the host reports the first setup's box goes to another host with room", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const small = await world.online(world.owner, "tumpel", {
    usage: { ...DEFAULT_USAGE, memoryBudgetMib: 6000, memoryAvailableMib: 30_000 },
  });
  const roomy = await world.online(world.owner, "tumpel-host", {
    usage: { ...DEFAULT_USAGE, loadAverage: 4.24, memoryBudgetMib: 36_130, memoryAvailableMib: 20_000 },
  });

  const first = ClaudeSetupSchema.parse(await (await startSetup(world, "claude")).json());
  const second = ClaudeSetupSchema.parse(await (await startSetup(world, "codex")).json());

  assert.equal((await small.next("ClaudeSetupBoxOffer")).claudeSetupId, first.claudeSetupId);
  assert.equal((await roomy.next("ClaudeSetupBoxOffer")).claudeSetupId, second.claudeSetupId);
  assert.equal(small.holds("ClaudeSetupBoxOffer"), false);
});

test("a channel 45 host takes a setup box at the default box size, and an older host gets the offer without a size", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const usage = { ...DEFAULT_USAGE, memoryBudgetMib: 6000, memoryHeldMib: 3952 };
  const older = await world.online(world.owner, "older", { protocolVersion: 44, usage });
  const sized = await world.online(world.owner, "sized", { protocolVersion: 45, usage });

  await startSetup(world, "first");

  const first = await sized.next("ClaudeSetupBoxOffer");
  assert.deepEqual([first.boxMemoryMib, first.boxDiskMib], [2048, 32_768]);
  assert.equal(older.holds("ClaudeSetupBoxOffer"), false, "2048 MiB free does not hold a 4096 MiB box");

  sized.report({ memoryHeldMib: 6000 });
  await sized.beats();
  older.report({ memoryHeldMib: 0 });
  await older.beats();
  await startSetup(world, "second");

  const second = await older.next("ClaudeSetupBoxOffer");
  assert.deepEqual([second.boxMemoryMib, second.boxDiskMib], [undefined, undefined]);
});

test("a sized setup offer still unacknowledged when its host reconnects on channel 44 is withdrawn and the setup fails NoHostOnline", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host", { protocolVersion: 45 });
  host.quiet();
  const { claudeSetupId } = ClaudeSetupSchema.parse(await (await startSetup(world)).json());
  const { boxId } = await host.next("ClaudeSetupBoxOffer");
  const discard = { type: "ClaudeSetupBoxDiscard", claudeSetupId, boxId };
  const carried = { ...host.carried(), received: host.carried().received - 1 };
  assert.equal(host.holds("ClaudeSetupBoxDiscard") || host.holds("ClaudeSetupBoxOffer"), false);
  const back = await world.reconnect(host, { protocolVersion: 44, carried });
  back.quiet();
  assert.deepEqual(await back.next("ClaudeSetupBoxDiscard"), discard, "the replayed offer slot");
  assert.deepEqual(await back.next("ClaudeSetupBoxDiscard"), discard, "the sweep's discard");
  assert.equal(back.holds("ClaudeSetupBoxOffer"), false);
  const read = await world.fetch(world.owner, "GET", `/v1/claude-setups/${claudeSetupId}`);
  const { status } = ClaudeSetupSchema.parse(await read.json());
  assert.deepEqual(status.state === "Failed" ? [status.reason, status.detail] : [status.state], [
    "NoHostOnline",
    `host ${host.hostId} reconnected on channel 44, which cannot carry the setup's box of 2048 MiB of memory and 32768 MiB of disk it was placed with; start the setup again`,
  ]);
  const usage = await world.fetch(world.owner, "GET", "/v1/hosts/usage");
  assert.equal(ReportedHostUsageSchema.array().parse(await usage.json())[0]?.memoryHeldMib, 0);
  const second = ClaudeSetupSchema.parse(await (await startSetup(world, "second")).json());
  const fresh = await back.next("ClaudeSetupBoxOffer");
  assert.deepEqual(
    [fresh.claudeSetupId, fresh.boxMemoryMib, fresh.boxDiskMib],
    [second.claudeSetupId, undefined, undefined],
  );
  assert.equal(back.closure(), null);
  assert.equal(back.holds("ClaudeSetupBoxDiscard") || back.holds("ClaudeSetupBoxOffer"), false);
  const again = await world.reconnect(back, { protocolVersion: 44, carried });
  assert.deepEqual(await again.next("ClaudeSetupBoxDiscard"), discard);
});

test("a sized setup waiting for an eviction fails NoHostOnline when its host reconnects on channel 44 and is never offered", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const usage = { ...DEFAULT_USAGE, memoryBudgetMib: 3200 };
  const host = await world.online(world.owner, "small", { protocolVersion: 45, usage });
  await world.startSession({ prompt: "keep work on the box", tags: [] });
  const idle = host.takeOffer();
  await host.claims(idle);
  await host.finishes(idle);
  host.report({ memoryHeldMib: 2048 });
  await host.beats();
  const { claudeSetupId, boxId } = ClaudeSetupSchema.parse(await (await startSetup(world)).json());
  assert.deepEqual(host.take("BoxTeardown"), { type: "BoxTeardown", sessionId: idle.sessionId, boxId: idle.boxId });
  const back = await world.reconnect(host, { protocolVersion: 44 });
  await world.settle();
  await back.dropsIdleBox(idle);
  back.report({ memoryHeldMib: 0 });
  await back.beats();
  assert.deepEqual(await back.next("ClaudeSetupBoxDiscard"), { type: "ClaudeSetupBoxDiscard", claudeSetupId, boxId });
  assert.equal(back.holds("ClaudeSetupBoxOffer"), false);
  const read = await world.fetch(world.owner, "GET", `/v1/claude-setups/${claudeSetupId}`);
  const { status } = ClaudeSetupSchema.parse(await read.json());
  assert.equal(status.state === "Failed" ? status.reason : status.state, "NoHostOnline");
  assert.deepEqual(world.tenantSql().exec("SELECT claude_setup_id FROM claude_setup_waits").toArray(), []);
});
