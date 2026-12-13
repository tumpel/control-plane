import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
  ClaudeSetupSchema,
  PersonaSchema,
  ProblemSchema,
  SecretSetSchema,
  StartedSessionSchema,
  StartSessionResultSchema,
  TenantEventSchema,
  TurnSchema,
} from "@tumpel/schemas";
import { RELEASE_CACHE_MS } from "../../src/releases.ts";
import { request } from "./harness/server.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

const startOnHeldHost = async (t: TestContext, protocolVersion: number) => {
  const world = await World.open();
  t.after(() => world.close());
  const usage = { ...DEFAULT_USAGE, memoryBudgetMib: 36130, memoryHeldMib: 34816, memoryAvailableMib: 34787 };
  const host = await world.online(world.owner, "host-1", { protocolVersion, usage });
  const listed = await world.fetch(world.owner, "GET", "/v1/personas");
  const [persona] = PersonaSchema.array().parse(await listed.json());
  assert.ok(persona);
  const sized = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${persona.personaId}`,
    JSON.stringify({ boxMemoryMib: 4096 }),
  );
  assert.equal(sized.status, 200, await sized.clone().text());
  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({
      personaId: persona.personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "build it",
    }),
  );
  return { host, started };
};

const withResolvers = () => {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};

const gateFirstRelease = (t: TestContext, world: World) => {
  const reached = withResolvers();
  const gate = withResolvers();
  const get = world.releases.get.bind(world.releases);
  let gated = false;
  t.mock.method(world.releases, "get", async (key: string) => {
    if (key === "current.json" && !gated) {
      gated = true;
      reached.resolve();
      await gate.promise;
    }
    return get(key);
  });
  return { reached: reached.promise, open: gate.resolve };
};

const HOST_READ = 'from "hosts" where ("hosts"."tenant_id" = ? and "hosts"."host_id" = ?)';

const gateFirstHostEntry = (t: TestContext, world: World, caller: RegExp) => {
  const reached = withResolvers();
  const gate = withResolvers();
  const prepare = world.db.prepare.bind(world.db);
  let gated = false;
  t.mock.method(world.db, "prepare", (query: string) => {
    const statement = prepare(query);
    if (gated || !query.includes(HOST_READ)) return statement;
    if (!caller.test(new Error().stack ?? "")) return statement;
    gated = true;
    const raw = statement.raw.bind(statement);
    statement.raw = async () => {
      reached.resolve();
      await gate.promise;
      return raw();
    };
    return statement;
  });
  return { reached: reached.promise, open: gate.resolve };
};

const gateFirstDrain = (t: TestContext, world: World) => {
  const reached = withResolvers();
  const gate = withResolvers();
  const tenant = world.tenantRpc() as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const drainReads = tenant.drainReads as (...args: unknown[]) => Promise<unknown>;
  let gated = false;
  t.mock.method(tenant, "drainReads", function (this: unknown, ...args: unknown[]) {
    const reads = drainReads.apply(this, args);
    if (gated) return reads;
    gated = true;
    reached.resolve();
    return gate.promise.then(() => reads);
  });
  return { reached: reached.promise, open: gate.resolve };
};

const arrives = (t: TestContext, host: { hostId: string }, type: string) => {
  const arrived = withResolvers();
  const inbox: { push: (...messages: { type: string }[]) => number } = Reflect.get(host, "inbox");
  const push = inbox.push.bind(inbox);
  inbox.push = (...messages) => {
    if (messages.some((message) => message.type === type)) arrived.resolve();
    return push(...messages);
  };
  t.after(() => {
    inbox.push = push;
  });
  return arrived.promise;
};

const patchRequest = (world: World, hostId: string, memoryOversubscriptionPercent: number) =>
  request(`${world.origin}/v1/hosts/${hostId}`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${world.owner.token}`, "content-type": "application/json" },
    body: JSON.stringify({ memoryOversubscriptionPercent }),
  });

const heldOnFullHost = async (
  t: TestContext,
  percent: number,
  memoryHeldMib: number,
  crew = false,
  hello: { channelProtocolOldest?: undefined } = {},
) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: 43, ...hello });
  const patched = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/hosts/${host.hostId}`,
    JSON.stringify({ memoryOversubscriptionPercent: percent }),
  );
  assert.equal(patched.status, 200);
  const personaId = await mcpPersona(world);
  const worker = await startBox(world, host, personaId, "start work", "Auto");
  await host.finishes(worker.offer);
  await host.dropsIdleBox(worker.offer);
  const cold = crew ? await startBox(world, host, personaId, "wait for room", "Auto", ["crew:x"]) : null;
  if (cold !== null) {
    await host.finishes(cold.offer);
    await host.dropsIdleBox(cold.offer);
  }
  host.report({ memoryHeldMib });
  await world.settle();
  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${worker.session.sessionId}/turns`,
    JSON.stringify({ prompt: "continue work" }),
  );
  assert.equal(sent.status, 200, await sent.clone().text());
  const held = TurnSchema.parse(await sent.json());
  assert.equal(host.holds("TurnOffer"), false);
  return { world, host, personaId, held, worker, cold };
};

test("a v43 host admits a 4096 MiB box with 34816 of 36130 MiB held", async (t) => {
  const { host, started } = await startOnHeldHost(t, 43);
  assert.equal(started.status, 200, await started.clone().text());
  assert.equal(host.takeOffer().boxMemoryMib, 4096);
});

test("a v42 host queues a 4096 MiB box with 34816 of 36130 MiB held against its bare budget", async (t) => {
  const { host, started } = await startOnHeldHost(t, 42);
  assert.equal(started.status, 200, await started.clone().text());
  assert.equal(StartedSessionSchema.parse(await started.json()).session.state, "Queued");
  assert.equal(host.holds("TurnOffer"), false);
});

test("a disk percentage raise appends nothing, and only a raise of a v43 host's memory percentage appends CapacityAvailable and offers the held turn at once", async (t) => {
  const { world, host, held, worker, cold } = await heldOnFullHost(t, 10, 33000, true);
  assert.ok(cold);
  await world.subscribe(worker.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["StartRefused", "CapacityAvailable"],
    crewTags: ["crew:x"],
  });
  host.report({ memoryAvailableMib: 4095 });
  await world.settle();
  const refused = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${cold.session.sessionId}/turns`,
    JSON.stringify({ prompt: "build part two" }),
  );
  assert.equal(ProblemSchema.parse(await refused.json()).code, "PoolExhausted");
  host.report({ memoryAvailableMib: DEFAULT_USAGE.memoryAvailableMib });
  await world.settle();
  const patch = (memoryOversubscriptionPercent: number) =>
    world.fetch(world.owner, "PATCH", `/v1/hosts/${host.hostId}`, JSON.stringify({ memoryOversubscriptionPercent }));
  const signals = async () => {
    const listed = await world.fetch(world.owner, "GET", "/v1/events?afterEventId=0&event=CapacityAvailable");
    assert.equal(listed.status, 200);
    return TenantEventSchema.array()
      .parse((await listed.json()).events)
      .map((event) => event.event === "CapacityAvailable" && { hostId: event.hostId, code: event.code });
  };

  const patchDisk = (diskOversubscriptionPercent: number) =>
    world.fetch(world.owner, "PATCH", `/v1/hosts/${host.hostId}`, JSON.stringify({ diskOversubscriptionPercent }));

  assert.equal((await patch(10)).status, 200);
  assert.equal((await patch(5)).status, 200);
  assert.equal((await patchDisk(100)).status, 200);
  assert.equal((await patchDisk(50)).status, 200);
  assert.deepEqual(await signals(), []);
  assert.equal(host.holds("TurnOffer"), false);

  assert.equal((await patchDisk(150)).status, 200);
  await host.beats();
  await host.beats();
  assert.deepEqual(await signals(), []);
  assert.equal(host.holds("TurnOffer"), false);

  assert.equal((await patch(25)).status, 200);
  assert.deepEqual(await signals(), [{ hostId: host.hostId, code: "PoolExhausted" }]);
  assert.equal(host.takeOffer().turnId, held.turnId);
});

test("a memory percentage raise on a v43 host whose Hello left out its oldest channel protocol offers the held turn at once", async (t) => {
  const { world, host, held } = await heldOnFullHost(t, 10, 33000, false, { channelProtocolOldest: undefined });
  const raised = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/hosts/${host.hostId}`,
    JSON.stringify({ memoryOversubscriptionPercent: 25 }),
  );
  assert.equal(raised.status, 200, await raised.clone().text());
  assert.equal(host.takeOffer().turnId, held.turnId);
});

test("a percentage decrease committed while a held turn's placement reads the release keeps the turn held", async (t) => {
  const { world, host, held } = await heldOnFullHost(t, 25, 36500);
  await world.passes(RELEASE_CACHE_MS + 1);
  const release = gateFirstRelease(t, world);
  try {
    host.report({ memoryHeldMib: 34000 });
    await release.reached;
    assert.equal((await patchRequest(world, host.hostId, 0)).status, 200);
  } finally {
    release.open();
  }
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
  const read = await world.fetch(world.owner, "GET", `/v1/turns/${held.turnId}`);
  assert.equal(TurnSchema.parse(await read.json()).state, "Offered");
});

test("a heartbeat and a later start's drain racing for one queued start waiting on an eviction send it one TurnOffer", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const usage = { ...DEFAULT_USAGE, memoryBudgetMib: 4000 };
  const host = await world.online(world.owner, "host-1", { protocolVersion: 43, usage });
  const zeroed = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/hosts/${host.hostId}`,
    JSON.stringify({ memoryOversubscriptionPercent: 0 }),
  );
  assert.equal(zeroed.status, 200);
  await world.startSession({ prompt: "keep work on the box", tags: [] });
  const idle = host.takeOffer();
  await host.claims(idle);
  await host.finishes(idle);
  host.report({ memoryHeldMib: 2048 });
  await host.beats();
  const waiting = await world.startSession({ prompt: "needs the room", tags: [] });
  host.take("BoxTeardown");
  await host.dropsIdleBox(idle);
  assert.equal(host.holds("TurnOffer"), false);

  const entry = gateFirstDrain(t, world);
  const offered = arrives(t, host, "TurnOffer");
  const later = world.tryStartSession({ prompt: "start after it", tags: [] });
  try {
    await entry.reached;
    host.report({ memoryHeldMib: 0 });
    await offered;
  } finally {
    entry.open();
  }
  const { started } = StartSessionResultSchema.parse(await later);
  assert.equal(started.kind === "Started" && started.started.session.state, "Queued");
  await world.settle();
  assert.deepEqual(
    host.received("TurnOffer").map((offer) => offer.type === "TurnOffer" && offer.sessionId),
    [waiting.sessionId],
  );
});

test("a setup moved by a heartbeat while the old host's dispatch waits is offered only by its new host", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const usage = { ...DEFAULT_USAGE, memoryBudgetMib: 6000 };
  const small = await world.online(world.owner, "small", { protocolVersion: 43, usage });
  const busy = await world.online(world.owner, "busy", {
    protocolVersion: 43,
    usage: { ...usage, memoryHeldMib: 6000 },
  });
  for (const host of [small, busy]) {
    const zeroed = await world.fetch(
      world.owner,
      "PATCH",
      `/v1/hosts/${host.hostId}`,
      JSON.stringify({ memoryOversubscriptionPercent: 0 }),
    );
    assert.equal(zeroed.status, 200);
  }
  await world.startSession({ prompt: "keep work on small", tags: [] });
  const onSmall = small.takeOffer();
  await small.claims(onSmall);
  await small.finishes(onSmall);
  small.report({ memoryHeldMib: 2048 });
  await small.beats();
  await world.passes(1);
  busy.report({ memoryHeldMib: 0 });
  await busy.beats();
  await world.startSession({ prompt: "keep work on busy", tags: [] });
  const onBusy = busy.takeOffer();
  await busy.claims(onBusy);
  await busy.finishes(onBusy);
  busy.report({ memoryHeldMib: 2048 });
  await busy.beats();
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({ name: "setup", secrets: [] }),
  );
  const { secretSetId } = SecretSetSchema.parse(await created.json());
  const started = await world.fetch(world.owner, "POST", "/v1/claude-setups", JSON.stringify({ secretSetId }));
  assert.equal(started.status, 200, await started.clone().text());
  const { claudeSetupId } = ClaudeSetupSchema.parse(await started.json());
  small.take("BoxTeardown");
  await small.dropsIdleBox(onSmall);
  assert.equal(small.holds("ClaudeSetupBoxOffer"), false);

  const entry = gateFirstHostEntry(t, world, /\.offerRoomedSetup \(/);
  const evicting = arrives(t, busy, "BoxTeardown");
  const raised = patchRequest(world, small.hostId, 1);
  try {
    await entry.reached;
    small.report({ memoryHeldMib: 2048 });
    await evicting;
  } finally {
    entry.open();
  }
  assert.equal((await raised).status, 200);
  await world.settle();
  busy.take("BoxTeardown");
  await busy.dropsIdleBox(onBusy);
  busy.report({ memoryHeldMib: 0 });
  await busy.beats();
  assert.equal(small.holds("ClaudeSetupBoxOffer"), false);
  assert.deepEqual(
    busy.received("ClaudeSetupBoxOffer").map((offer) => offer.type === "ClaudeSetupBoxOffer" && offer.claudeSetupId),
    [claudeSetupId],
  );
  const read = await world.fetch(world.owner, "GET", `/v1/claude-setups/${claudeSetupId}`);
  assert.equal(ClaudeSetupSchema.parse(await read.json()).status.state, "Starting");
});
