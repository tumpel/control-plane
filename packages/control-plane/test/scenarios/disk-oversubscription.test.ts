import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PersonaSchema,
  ReportedHostUsageSchema,
  StartedSessionSchema,
  TenantEventSchema,
  TurnSchema,
} from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

const HELD = { ...DEFAULT_USAGE, diskBudgetMib: 380_000, diskHeldMib: 360_448 };
const ROOMY = { diskAvailableMib: 120_000, diskFloorMib: 47_628 };

const CASES = [
  { protocolVersion: 43, diskOversubscriptionPercent: 0, placed: false },
  { protocolVersion: 44, diskOversubscriptionPercent: 0, placed: false },
  { protocolVersion: 44, diskOversubscriptionPercent: 100, placed: true },
  { protocolVersion: 43, diskOversubscriptionPercent: 100, placed: false },
];

for (const { protocolVersion, diskOversubscriptionPercent, placed } of CASES) {
  test(`a 32768 MiB box disk with 360448 of 380000 MiB held at ${diskOversubscriptionPercent}% on a v${protocolVersion} host is ${placed ? "placed" : "queued"}`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1", { protocolVersion, usage: HELD, diskRoom: ROOMY });
    const patched = await world.fetch(
      world.owner,
      "PATCH",
      `/v1/hosts/${host.hostId}`,
      JSON.stringify({ diskOversubscriptionPercent }),
    );
    assert.equal(patched.status, 200, await patched.clone().text());
    const listed = await world.fetch(world.owner, "GET", "/v1/personas");
    assert.equal(listed.status, 200);
    const [persona] = PersonaSchema.array().parse(await listed.json());
    assert.ok(persona);
    const { personaId } = persona;
    const sized = await world.fetch(
      world.owner,
      "PATCH",
      `/v1/personas/${personaId}`,
      JSON.stringify({ boxDiskMib: 32_768 }),
    );
    assert.equal(sized.status, 200, await sized.clone().text());
    const started = await world.fetch(
      world.owner,
      "POST",
      "/v1/sessions",
      JSON.stringify({ personaId, repository: "https://github.com/acme/app", model: "opus", prompt: "build it" }),
    );
    if (placed) {
      assert.equal(started.status, 200, await started.clone().text());
      assert.equal(host.takeOffer().boxDiskMib, 32768);
      return;
    }
    assert.equal(started.status, 200, await started.clone().text());
    assert.equal(StartedSessionSchema.parse(await started.json()).session.state, "Queued");
    assert.equal(host.holds("TurnOffer"), false);
  });
}

test("a heartbeat sample and an earlier offer still restoring leave too little room above the floor for another box, so a start waits Queued", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: 44, diskRoom: ROOMY });
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);
  assert.equal((await world.session(session.sessionId)).state, "Stopped");
  await world.passes(30_001);
  host.report({}, { diskAvailableMib: 47_628 + 8192 + 4096, diskFloorMib: 47_628 });
  await world.settle();
  const usage = await world.fetch(world.owner, "GET", "/v1/hosts/usage");
  assert.deepEqual(ReportedHostUsageSchema.array().parse(await usage.json())[0]?.diskFree, {
    state: "Reported",
    diskAvailableMib: 59_916,
    diskFloorMib: 47_628,
  });
  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "continue work" }),
  );
  assert.equal(sent.status, 200, await sent.clone().text());
  const restoring = host.takeOffer();
  assert.equal(restoring.sessionId, session.sessionId);

  const personaId = await mcpPersona(world);
  const refused = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({ personaId, repository: "https://github.com/acme/app", model: "opus", prompt: "build more" }),
  );
  assert.equal(refused.status, 200, await refused.clone().text());
  assert.equal(StartedSessionSchema.parse(await refused.json()).session.state, "Queued");
  assert.equal(host.holds("TurnOffer"), false);
});

test("raising a v44 host's disk percentage with one allowance above the floor appends CapacityAvailable and offers the turn waiting for disk at the next heartbeat", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const diskRoom = { diskAvailableMib: 47_628 + 8192, diskFloorMib: 47_628 };
  const host = await world.online(world.owner, "host-1", { protocolVersion: 44, usage: HELD, diskRoom });
  const patch = (diskOversubscriptionPercent: number) =>
    world.fetch(world.owner, "PATCH", `/v1/hosts/${host.hostId}`, JSON.stringify({ diskOversubscriptionPercent }));
  const personaId = await mcpPersona(world);
  const worker = await startBox(world, host, personaId, "start work", "Auto");
  await host.finishes(worker.offer);
  await host.dropsIdleBox(worker.offer);
  const cold = await startBox(world, host, personaId, "wait for room", "Auto", ["crew:x"]);
  await host.finishes(cold.offer);
  await host.dropsIdleBox(cold.offer);
  assert.equal((await patch(0)).status, 200);
  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${worker.session.sessionId}/turns`,
    JSON.stringify({ prompt: "continue work" }),
  );
  assert.equal(sent.status, 200, await sent.clone().text());
  const held = TurnSchema.parse(await sent.json());
  assert.equal(host.holds("TurnOffer"), false);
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
  assert.equal(refused.status, 409, await refused.clone().text());
  host.report({ memoryAvailableMib: DEFAULT_USAGE.memoryAvailableMib });
  await world.settle();

  assert.equal((await patch(100)).status, 200);
  const listed = await world.fetch(world.owner, "GET", "/v1/events?afterEventId=0&event=CapacityAvailable");
  assert.deepEqual(
    TenantEventSchema.array()
      .parse((await listed.json()).events)
      .map((event) => event.event === "CapacityAvailable" && event.hostId),
    [host.hostId],
  );
  await host.beats();
  assert.equal(host.takeOffer().turnId, held.turnId);
});

test("free disk rising past a small queued box that waits on memory, then by 7168 MiB to a larger held turn's fit threshold, offers the held turn", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const diskRoom = { diskAvailableMib: 47_628 + 8192 + 4096, diskFloorMib: 47_628 };
  const host = await world.online(world.owner, "host-1", { protocolVersion: 44, diskRoom });
  const waiting = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);
  await world.startSession({ prompt: "keep a box running", tags: [] });
  await host.claims(host.takeOffer());
  const short = { diskAvailableMib: 52_000, diskFloorMib: 47_628 };
  for (let beat = 0; beat < 3; beat++) await host.reports({ memoryHeldMib: 30_000 }, short);
  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${waiting.sessionId}/turns`,
    JSON.stringify({ prompt: "continue work" }),
  );
  assert.equal(sent.status, 200, await sent.clone().text());
  const held = TurnSchema.parse(await sent.json());
  const listed = await world.fetch(world.owner, "GET", "/v1/personas");
  const [persona] = PersonaSchema.array().parse(await listed.json());
  assert.ok(persona);
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/personas",
    JSON.stringify({
      name: "small disk, large memory",
      harness: "ClaudeCode",
      secretSetId: persona.secretSetId,
      connectorIds: [],
      boxMemoryMib: 16_384,
      boxDiskMib: 1024,
    }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({
      personaId: PersonaSchema.parse(await created.json()).personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "small job",
    }),
  );
  assert.equal(started.status, 200, await started.clone().text());
  assert.equal(StartedSessionSchema.parse(await started.json()).session.state, "Queued");
  for (let beat = 0; beat < 2; beat++) await host.reports({});
  assert.equal(host.holds("TurnOffer"), false);

  for (let beat = 0; beat < 3; beat++)
    await host.reports({}, { diskAvailableMib: 47_628 + 8192 + 1024, diskFloorMib: 47_628 });
  assert.equal(host.holds("TurnOffer"), false);

  await host.reports({}, { diskAvailableMib: 47_628 + 8192 + 8192, diskFloorMib: 47_628 });
  assert.equal(host.takeOffer().turnId, held.turnId);
  assert.equal(host.holds("TurnOffer"), false);
});

test("a turn requeued off a revoked host onto a host short of disk is offered once that host's free disk rises by half an allowance to its threshold", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const revoked = await world.online(world.owner, "host-1", { protocolVersion: 44, diskRoom: ROOMY });
  revoked.quiet();
  await world.startSession({ prompt: "wait for the claim", tags: [] });
  const unclaimed = revoked.takeOffer();
  const diskRoom = { diskAvailableMib: 47_628 + 4096, diskFloorMib: 47_628 };
  const host = await world.online(world.owner, "host-2", { protocolVersion: 44, diskRoom });
  host.quiet();
  for (let beat = 0; beat < 3; beat++) await host.reports({});
  const revoke = await world.fetch(world.owner, "POST", `/v1/hosts/${revoked.hostId}/revoke`, "{}");
  assert.equal(revoke.status, 200, await revoke.clone().text());
  for (let beat = 0; beat < 2; beat++) await host.reports({});
  assert.equal(host.holds("TurnOffer"), false);

  await host.reports({}, { diskAvailableMib: 47_628 + 8192, diskFloorMib: 47_628 });
  assert.equal(host.takeOffer().turnId, unclaimed.turnId);
});
