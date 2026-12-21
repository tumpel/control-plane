import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxMemoryLimit, PersonaSummarySchema, ProblemSchema, StartedSessionSchema } from "@tumpel/schemas";
import { listItems } from "../listed.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";

const PRESSURES = [
  {
    floor: "memory",
    usage: { memoryAvailableMib: 4095 },
    diskRoom: { diskAvailableMib: 500_000, diskFloorMib: 16_384 },
    detail: /host-1 reports 4095 MiB of free memory, under the 4096 MiB floor/,
  },
  {
    floor: "disk",
    usage: {},
    diskRoom: { diskAvailableMib: 16_383, diskFloorMib: 16_384 },
    detail: /host-1 reports 16383 MiB of free disk, under its 16384 MiB floor/,
  },
];

const RECOVERED = { memoryAvailableMib: DEFAULT_USAGE.memoryAvailableMib };
const RECOVERED_DISK = { diskAvailableMib: 500_000, diskFloorMib: 16_384 };
const FULL = DEFAULT_USAGE.memoryBudgetMib;

const turnCount = (world: World): unknown => world.tenantSql().exec("SELECT COUNT(*) AS turns FROM turns").one().turns;

const offerState = (world: World, turnId: string) => ({
  ...world.tenantSql().exec("SELECT state, offer_sent FROM turns WHERE turn_id = ?", turnId).one(),
});

const reserveNoMore = async (world: World, hostId: string): Promise<void> => {
  const patched = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/hosts/${hostId}`,
    JSON.stringify({ memoryOversubscriptionPercent: 0 }),
  );
  assert.equal(patched.status, 200, await patched.clone().text());
};

for (const { floor, usage, diskRoom, detail } of PRESSURES) {
  test(`a heartbeat under the ${floor} floor queues a start, refuses a warm send and a cold send with PoolExhausted and no turn, and a running turn completes`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1", { oversubscribed: true });
    const running = await world.startSession({ prompt: "keep running", tags: [] });
    const runningOffer = host.takeOffer();
    await host.claims(runningOffer);
    const warm = await world.startSession({ prompt: "leave a warm box", tags: [] });
    const warmOffer = host.takeOffer();
    await host.claims(warmOffer);
    await host.finishes(warmOffer);
    assert.equal((await world.session(warm.sessionId)).state, "Idle");
    const cold = await world.startSession({ prompt: "leave a stopped session", tags: [] });
    const coldOffer = host.takeOffer();
    await host.claims(coldOffer);
    await host.finishes(coldOffer);
    await host.dropsIdleBox(coldOffer);
    assert.equal((await world.session(cold.sessionId)).state, "Stopped");

    await host.reports(usage, diskRoom);
    if (floor === "memory") {
      const warmBox = { sessionId: warm.sessionId, boxId: warmOffer.boxId };
      assert.deepEqual(host.take("BoxSuspend"), { type: "BoxSuspend", ...warmBox });
      await host.says({ type: "BoxSuspended", ...warmBox, diskBytes: 1_073_741_824 });
    }
    const turns = turnCount(world);

    const [persona] = listItems(PersonaSummarySchema).parse(
      await (await world.fetch(world.owner, "GET", "/v1/personas")).json(),
    );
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
    assert.equal(started.status, 200, await started.clone().text());
    assert.equal(StartedSessionSchema.parse(await started.json()).session.state, "Queued");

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

    const coldSent = await world.fetch(
      world.owner,
      "POST",
      `/v1/sessions/${cold.sessionId}/turns`,
      JSON.stringify({ prompt: "start the stopped session again" }),
    );
    assert.equal(coldSent.status, 409);
    const coldProblem = ProblemSchema.parse(await coldSent.json());
    assert.equal(coldProblem.code, "PoolExhausted");
    assert.match(coldProblem.detail, detail);
    assert.equal(turnCount(world), turns);
    assert.equal(host.holds("TurnOffer"), false);

    await host.finishes(runningOffer);
    assert.equal((await world.turn(runningOffer.turnId)).state, "Completed");
    assert.equal((await world.session(running.sessionId)).state, "Idle");
  });

  test(`a heartbeat under the ${floor} floor that frees memory keeps a held turn Offered and unsent, and one above both floors places it`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1", { oversubscribed: true });
    const session = await world.startSession({ prompt: "start work", tags: [] });
    const first = host.takeOffer();
    await host.claims(first);
    await host.finishes(first);
    await host.dropsIdleBox(first);
    await host.reports({ memoryHeldMib: FULL * 2 });
    const held = await world.sendTurn(session.sessionId, "continue work");
    assert.equal((await world.turn(held.turnId)).state, "Offered");
    assert.equal(host.holds("TurnOffer"), false);

    await host.reports({ memoryHeldMib: 0, ...usage }, diskRoom);
    assert.equal((await world.turn(held.turnId)).state, "Offered");
    assert.equal(host.holds("TurnOffer"), false);

    await host.reports(RECOVERED, RECOVERED_DISK);
    assert.equal(host.takeOffer().turnId, held.turnId);
  });

  test(`a HostUpdating handoff whose only viable host is under the ${floor} floor and needs an eviction is held, and recovery places it with that eviction`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const frozen = await world.online(world.owner, "frozen", { oversubscribed: true });
    await reserveNoMore(world, frozen.hostId);
    await world.startSession({ prompt: "leave an idle box", tags: [] });
    const idle = frozen.takeOffer();
    await frozen.claims(idle);
    await frozen.finishes(idle);
    await frozen.reports({ memoryHeldMib: FULL, ...usage }, diskRoom);
    const idleBox = { type: "BoxSuspend", sessionId: idle.sessionId, boxId: idle.boxId };
    if (floor === "memory") assert.deepEqual(frozen.take("BoxSuspend"), idleBox);
    const updating = await world.online(world.owner, "updating", { oversubscribed: true });
    await reserveNoMore(world, updating.hostId);
    const moving = await world.startSession({ prompt: "move with the update", tags: [] });
    const offer = updating.takeOffer();

    await updating.says({
      type: "TurnFailed",
      turnId: offer.turnId,
      reason: "HostUpdating",
      detail: "the supervisor is updating",
      failedAt: new Date().toISOString(),
    });
    await updating.reports({ memoryHeldMib: FULL });
    assert.deepEqual(offerState(world, offer.turnId), { state: "Offered", offer_sent: 0 });
    assert.equal((await world.session(moving.sessionId)).state, "Stopped");
    assert.equal(frozen.holds("TurnOffer"), false);

    await frozen.reports({ memoryHeldMib: FULL, ...RECOVERED }, RECOVERED_DISK);
    if (floor === "disk") assert.deepEqual(frozen.take("BoxSuspend"), idleBox);
    await frozen.dropsIdleBox(idle);
    await frozen.reports({ memoryHeldMib: FULL - BoxMemoryLimit.DefaultMib });
    assert.equal(frozen.takeOffer().turnId, offer.turnId);
  });

  test(`a heartbeat repeating a sample under the ${floor} floor within 30 s writes no tenant row`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1", { oversubscribed: true });
    host.quiet();
    await host.reports(usage, diskRoom);
    await world.passes(1_000);
    const before = world.tenantRowsWritten();

    await host.reports(usage, diskRoom);

    assert.equal(world.tenantRowsWritten() - before, 0);
  });
}
