import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, ProblemSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";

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

const turnCount = (world: World): number => world.tenantSql().exec("SELECT turn_id FROM turns").toArray().length;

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

  test(`a heartbeat under the ${floor} floor that frees memory keeps a held turn Offered and unsent`, async (t) => {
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

    host.report({ memoryHeldMib: 0, ...usage }, diskRoom);
    await world.passes(60_000);

    assert.equal((await world.turn(held.turnId)).state, "Offered");
    assert.equal(host.holds("TurnOffer"), false);
  });
}
