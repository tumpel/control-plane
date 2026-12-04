import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, ProblemSchema, TenantEventSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

const PRESSURES = [
  {
    floor: "memory",
    protocolVersion: 43,
    usage: { memoryAvailableMib: 4095 },
    diskRoom: { diskAvailableMib: 500_000, diskFloorMib: 16_384 },
    detail: /host-1 reports 4095 MiB of free memory, under the 4096 MiB floor/,
  },
  {
    floor: "disk",
    protocolVersion: 44,
    usage: {},
    diskRoom: { diskAvailableMib: 16_383, diskFloorMib: 16_384 },
    detail: /host-1 reports 16383 MiB of free disk, under its 16384 MiB floor/,
  },
];

const RECOVERED = { memoryAvailableMib: DEFAULT_USAGE.memoryAvailableMib };
const RECOVERED_DISK = { diskAvailableMib: 500_000, diskFloorMib: 16_384 };

const turnCount = (world: World): unknown => world.tenantSql().exec("SELECT COUNT(*) AS turns FROM turns").one().turns;

const capacitySignals = async (world: World) => {
  const listed = await world.fetch(world.owner, "GET", "/v1/events?afterEventId=0&event=CapacityAvailable");
  assert.equal(listed.status, 200);
  return TenantEventSchema.array()
    .parse((await listed.json()).events)
    .map((event) => event.event === "CapacityAvailable" && { hostId: event.hostId, code: event.code });
};

for (const { floor, protocolVersion, usage, diskRoom, detail } of PRESSURES) {
  test(`a heartbeat under the ${floor} floor refuses a start and a warm send with PoolExhausted and no turn, and a running turn completes`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1", { protocolVersion });
    const running = await world.startSession({ prompt: "keep running", tags: [] });
    const runningOffer = host.takeOffer();
    await host.claims(runningOffer);
    const warm = await world.startSession({ prompt: "leave a warm box", tags: [] });
    const warmOffer = host.takeOffer();
    await host.claims(warmOffer);
    await host.finishes(warmOffer);
    assert.equal((await world.session(warm.sessionId)).state, "Idle");

    host.report(usage, diskRoom);
    await world.settle();
    const turns = turnCount(world);

    const [persona] = PersonaSchema.array().parse(await (await world.fetch(world.owner, "GET", "/v1/personas")).json());
    assert.ok(persona);
    const started = await world.fetch(
      world.owner,
      "POST",
      "/v1/sessions",
      JSON.stringify({
        personaId: persona.personaId,
        repository: "https://github.com/acme/app",
        model: "opus",
        prompt: "start more work",
      }),
    );
    assert.equal(started.status, 409);
    const startProblem = ProblemSchema.parse(await started.json());
    assert.equal(startProblem.code, "PoolExhausted");
    assert.match(startProblem.detail, detail);

    const sent = await world.fetch(
      world.owner,
      "POST",
      `/v1/sessions/${warm.sessionId}/turns`,
      JSON.stringify({ prompt: "resume the warm box" }),
    );
    assert.equal(sent.status, 409);
    const sendProblem = ProblemSchema.parse(await sent.json());
    assert.equal(sendProblem.code, "PoolExhausted");
    assert.match(sendProblem.detail, detail);
    assert.equal(turnCount(world), turns);
    assert.equal(host.holds("TurnOffer"), false);

    await host.finishes(runningOffer);
    assert.equal((await world.turn(runningOffer.turnId)).state, "Completed");
    assert.equal((await world.session(running.sessionId)).state, "Idle");
  });

  test(`a heartbeat under the ${floor} floor that frees memory keeps a held turn Offered and unsent, and one above both floors places it`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1", { protocolVersion });
    const session = await world.startSession({ prompt: "start work", tags: [] });
    const first = host.takeOffer();
    await host.claims(first);
    await host.finishes(first);
    await host.dropsIdleBox(first);
    host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib * 2 });
    await world.settle();
    const held = await world.sendTurn(session.sessionId, "continue work");
    assert.equal((await world.turn(held.turnId)).state, "Offered");
    assert.equal(host.holds("TurnOffer"), false);

    host.report({ memoryHeldMib: 0, ...usage }, diskRoom);
    await world.settle();
    assert.equal((await world.turn(held.turnId)).state, "Offered");
    assert.equal(host.holds("TurnOffer"), false);

    host.report(RECOVERED, RECOVERED_DISK);
    await world.settle();
    assert.equal(host.takeOffer().turnId, held.turnId);
  });

  test(`a heartbeat under the ${floor} floor leaves an accepted turn Offered and unsent and keeps a refused warm send waiting, and the next above both floors appends CapacityAvailable and dispatches it`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1", { protocolVersion });
    const personaId = await mcpPersona(world);
    const foreman = await startBox(world, host, personaId, "plan the work", "Warm");
    await host.finishes(foreman.offer);
    await world.subscribe(foreman.session, {
      prompt: "hand out the next step",
      goal: "the work is merged",
      events: ["CapacityAvailable"],
      crewTags: ["crew:x"],
    });
    const crew = await startBox(world, host, personaId, "review part one", "Warm", ["crew:x"]);
    await host.finishes(crew.offer);
    const worker = await startBox(world, host, personaId, "build part one", "Warm");
    const queued = await world.sendTurn(worker.session.sessionId, "build part two");

    host.report({ memoryHeldMib: 8192, ...usage }, diskRoom);
    await world.settle();
    const refused = await world.fetch(
      world.owner,
      "POST",
      `/v1/sessions/${crew.session.sessionId}/turns`,
      JSON.stringify({ prompt: "review part two" }),
    );
    assert.equal(ProblemSchema.parse(await refused.json()).code, "PoolExhausted");
    await host.finishes(worker.offer);
    host.report({ memoryHeldMib: 0, ...usage }, diskRoom);
    await world.settle();
    assert.equal((await world.turn(queued.turnId)).state, "Offered");
    assert.equal(host.holds("TurnOffer"), false);
    assert.deepEqual(await capacitySignals(world), []);

    host.report(RECOVERED, RECOVERED_DISK);
    await world.settle();
    assert.deepEqual(await capacitySignals(world), [{ hostId: host.hostId, code: "PoolExhausted" }]);
    assert.ok(
      host.received("TurnOffer").some((message) => message.type === "TurnOffer" && message.turnId === queued.turnId),
    );
  });

  test(`a HostUpdating handoff whose only viable host is under the ${floor} floor keeps the turn Offered and unsent until that host recovers`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const updating = await world.online(world.owner, "host-1", { protocolVersion });
    const pressed = await world.online(world.owner, "host-2", { protocolVersion });
    pressed.report(usage, diskRoom);
    await world.settle();
    await world.startSession({ prompt: "move with the update", tags: [] });
    const offer = updating.takeOffer();

    await updating.says({
      type: "TurnFailed",
      turnId: offer.turnId,
      reason: "HostUpdating",
      detail: "the supervisor is updating",
      failedAt: new Date().toISOString(),
    });
    await world.settle();
    assert.equal((await world.turn(offer.turnId)).state, "Offered");
    assert.equal(pressed.holds("TurnOffer"), false);

    pressed.report(RECOVERED, RECOVERED_DISK);
    await world.settle();
    assert.equal(pressed.takeOffer().turnId, offer.turnId);
  });

  test(`a heartbeat repeating a sample under the ${floor} floor within 30 s writes no tenant row`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1", { protocolVersion });
    host.quiet();
    host.report(usage, diskRoom);
    await world.settle();
    await world.passes(1_000);
    const before = world.tenantRowsWritten();

    host.report(usage, diskRoom);
    await world.settle();

    assert.equal(world.tenantRowsWritten() - before, 0);
  });
}
