import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
  ClaudeSetupSchema,
  PersonaSchema,
  ProblemSchema,
  SecretSetSchema,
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

const gateFirstHostsRead = (t: TestContext, world: World) => {
  const reached = withResolvers();
  const gate = withResolvers();
  const prepare = world.db.prepare.bind(world.db);
  let gated = false;
  t.mock.method(world.db, "prepare", (query: string) => {
    const statement = prepare(query);
    if (gated || !query.includes("FROM hosts WHERE tenant_id = ? ORDER BY")) return statement;
    gated = true;
    const all = statement.all.bind(statement);
    statement.all = async () => {
      reached.resolve();
      await gate.promise;
      return all();
    };
    return statement;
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

const heldOnFullHost = async (t: TestContext, percent: number, memoryHeldMib: number) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: 43 });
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
  return { world, host, personaId, held, worker };
};

test("a v43 host admits a 4096 MiB box with 34816 of 36130 MiB held", async (t) => {
  const { host, started } = await startOnHeldHost(t, 43);
  assert.equal(started.status, 200, await started.clone().text());
  assert.equal(host.takeOffer().boxMemoryMib, 4096);
});

test("a v42 host refuses a 4096 MiB box with 34816 of 36130 MiB held against its bare budget", async (t) => {
  const { started } = await startOnHeldHost(t, 42);
  assert.equal(started.status, 409);
  const problem = ProblemSchema.parse(await started.json());
  assert.equal(problem.code, "PoolExhausted");
  assert.match(
    problem.detail,
    /host-1 has a box memory reservation limit of 36130 MiB, its reported memory budget, its boxes reserve 34816 MiB of it, and the persona's boxes need 4096 MiB/,
  );
});

test("only a raise of a v43 host's percentage appends CapacityAvailable and offers the held turn", async (t) => {
  const { world, host, personaId, held, worker } = await heldOnFullHost(t, 10, 33000);
  await world.subscribe(worker.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["StartRefused", "CapacityAvailable"],
    crewTags: ["crew:x"],
  });
  const refused = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({
      personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "build part two",
      tags: ["crew:x"],
    }),
  );
  assert.equal(ProblemSchema.parse(await refused.json()).code, "PoolExhausted");
  const patch = (memoryOversubscriptionPercent: number) =>
    world.fetch(world.owner, "PATCH", `/v1/hosts/${host.hostId}`, JSON.stringify({ memoryOversubscriptionPercent }));
  const signals = async () => {
    const listed = await world.fetch(world.owner, "GET", "/v1/events?afterEventId=0&event=CapacityAvailable");
    assert.equal(listed.status, 200);
    return TenantEventSchema.array()
      .parse((await listed.json()).events)
      .map((event) => event.event === "CapacityAvailable" && { hostId: event.hostId, code: event.code });
  };

  assert.equal((await patch(10)).status, 200);
  assert.equal((await patch(5)).status, 200);
  assert.deepEqual(await signals(), []);
  assert.equal(host.holds("TurnOffer"), false);

  assert.equal((await patch(25)).status, 200);
  assert.deepEqual(await signals(), [{ hostId: host.hostId, code: "PoolExhausted" }]);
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

test("a heartbeat and a raise racing for one held turn send it one TurnOffer", async (t) => {
  const { world, host, held } = await heldOnFullHost(t, 0, 30000);
  const release = gateFirstHostsRead(t, world);
  const offered = arrives(t, host, "TurnOffer");
  let raised: Promise<Response> | undefined;
  try {
    raised = patchRequest(world, host.hostId, 25);
    await release.reached;
    host.report({ memoryHeldMib: 29000 });
    await offered;
  } finally {
    release.open();
  }
  assert.equal((await raised).status, 200);
  await world.settle();
  assert.equal(host.takeOffer().turnId, held.turnId);
  assert.equal(host.holds("TurnOffer"), false);
});

test("two dispatches racing for one waiting setup send one offer and never move it after the claim", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const usage = { ...DEFAULT_USAGE, memoryBudgetMib: 6000 };
  const small = await world.online(world.owner, "small", { protocolVersion: 43, usage });
  const busy = await world.online(world.owner, "busy", {
    protocolVersion: 43,
    usage: { ...DEFAULT_USAGE, memoryHeldMib: 37500 },
  });
  const zeroed = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/hosts/${small.hostId}`,
    JSON.stringify({ memoryOversubscriptionPercent: 0 }),
  );
  assert.equal(zeroed.status, 200);
  await world.startSession({ prompt: "keep work on the box", tags: [] });
  const idle = small.takeOffer();
  await small.claims(idle);
  await small.finishes(idle);
  small.report({ memoryHeldMib: 2048 });
  await small.beats();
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
  await small.dropsIdleBox(idle);
  busy.report({ memoryHeldMib: 0 });
  await busy.beats();
  assert.equal(small.holds("ClaudeSetupBoxOffer"), false);

  const release = gateFirstHostsRead(t, world);
  try {
    small.report({ memoryHeldMib: 2048 });
    await release.reached;
    assert.equal((await patchRequest(world, small.hostId, 25)).status, 200);
  } finally {
    release.open();
  }
  await world.settle();
  assert.equal(small.received("ClaudeSetupBoxOffer").length, 1);
  assert.equal(busy.holds("ClaudeSetupBoxOffer"), false);
  const read = await world.fetch(world.owner, "GET", `/v1/claude-setups/${claudeSetupId}`);
  assert.equal(ClaudeSetupSchema.parse(await read.json()).status.state, "Starting");
});
