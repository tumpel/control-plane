import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BoxMemoryLimit, ClaudeSetupSchema, PersonaSchema, ProblemSchema, SecretSetSchema } from "@tumpel/schemas";
import { z } from "zod";
import { installApp } from "./harness/github.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { TENANT_ID, World } from "./harness/world.ts";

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

const RESERVATION_LIMIT = Math.floor((DEFAULT_USAGE.memoryBudgetMib * 125) / 100);

const offerState = (world: World, turnId: string) => ({
  ...world.tenantSql().exec("SELECT state, offer_sent FROM turns WHERE turn_id = ?", turnId).one(),
});

const { setImmediate: realSetImmediate } = globalThis;
const realNow = performance.now.bind(performance);

const pressureStored = async (world: World, hostId: string): Promise<void> => {
  const deadline = realNow() + 3_000;
  while (realNow() < deadline) {
    const [row] = world
      .tenantSql()
      .exec(
        `SELECT r.memory_available_mib < 4096 OR COALESCE(d.disk_available_mib < d.disk_floor_mib, 0) AS pressed
        FROM host_reports r LEFT JOIN host_disk_free d ON d.host_id = r.host_id WHERE r.host_id = ?`,
        hostId,
      )
      .toArray();
    if (row?.pressed === 1) return;
    await new Promise<void>((resolve) => realSetImmediate(resolve));
  }
  throw new Error(`host ${hostId} never stored a report under a floor`);
};

const withResolvers = () => {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};

const gateNextToken = (world: World) => {
  const reached = withResolvers();
  const gate = withResolvers();
  world.github.beforeInstallationToken = () => {
    world.github.beforeInstallationToken = () => Promise.resolve();
    reached.resolve();
    return gate.promise;
  };
  return { reached: reached.promise, open: gate.resolve };
};

const gateNextSetupHostRead = (t: TestContext, world: World) => {
  const reached = withResolvers();
  const gate = withResolvers();
  const prepare = world.db.prepare.bind(world.db);
  let gated = false;
  t.mock.method(world.db, "prepare", (query: string) => {
    const statement = prepare(query);
    if (gated || !query.includes('from "hosts" where ("hosts"."tenant_id" = ? and "hosts"."host_id" = ?)'))
      return statement;
    if (!/\.claudeSetupImage \(/.test(new Error().stack ?? "")) return statement;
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

  test(`a queued warm turn prepared while its host at its reservation limit is under the ${floor} floor waits on its Idle session and resumes on the same box`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1", { protocolVersion });
    const session = await world.startSession({ prompt: "build part one", tags: [] });
    const running = host.takeOffer();
    await host.claims(running);
    const queued = await world.sendTurn(session.sessionId, "build part two");
    host.report({ memoryHeldMib: RESERVATION_LIMIT });
    await world.settle();

    host.report({ memoryHeldMib: RESERVATION_LIMIT, ...usage }, diskRoom);
    await world.settle();
    await host.finishes(running);
    await world.settle();

    assert.equal(host.holds("TurnOffer"), false);
    assert.deepEqual(offerState(world, queued.turnId), { state: "Offered", offer_sent: 0 });
    assert.equal((await world.session(session.sessionId)).state, "Idle");

    host.report({ memoryHeldMib: RESERVATION_LIMIT, ...RECOVERED }, RECOVERED_DISK);
    await world.settle();
    const resumed = host.takeOffer();
    assert.deepEqual([resumed.turnId, resumed.boxId], [queued.turnId, running.boxId]);
    assert.equal((await world.session(session.sessionId)).state, "Running");
  });

  test(`a cold turn whose offer meets a heartbeat under the ${floor} floor during preparation keeps its box and is offered once the host recovers`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    await installApp(world.db, TENANT_ID, "acme");
    const host = await world.online(world.owner, "host-1", { protocolVersion });

    const token = gateNextToken(world);
    const starting = world.startSession({ prompt: "start cold", tags: [] });
    await token.reached;
    host.report(usage, diskRoom);
    await pressureStored(world, host.hostId);
    token.open();
    const session = await starting;
    await world.settle();

    assert.equal(host.holds("TurnOffer"), false);
    const turn = z
      .object({ turn_id: z.string(), box_id: z.string() })
      .parse(world.tenantSql().exec("SELECT turn_id, box_id FROM turns WHERE session_id = ?", session.sessionId).one());
    assert.deepEqual(offerState(world, turn.turn_id), { state: "Offered", offer_sent: 0 });
    assert.equal((await world.session(session.sessionId)).state, "Starting");

    host.report(RECOVERED, RECOVERED_DISK);
    await world.settle();
    const offer = host.takeOffer();
    assert.deepEqual([offer.turnId, offer.boxId], [turn.turn_id, turn.box_id]);
  });

  test(`a HostUpdating handoff whose only viable host is under the ${floor} floor and needs an eviction is held, and recovery places it with that eviction`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const frozen = await world.online(world.owner, "frozen", { protocolVersion });
    await world.startSession({ prompt: "leave an idle box", tags: [] });
    const idle = frozen.takeOffer();
    await frozen.claims(idle);
    await frozen.finishes(idle);
    frozen.report({ memoryHeldMib: RESERVATION_LIMIT, ...usage }, diskRoom);
    await world.settle();
    const updating = await world.online(world.owner, "updating", { protocolVersion });
    const moving = await world.startSession({ prompt: "move with the update", tags: [] });
    const offer = updating.takeOffer();

    await updating.says({
      type: "TurnFailed",
      turnId: offer.turnId,
      reason: "HostUpdating",
      detail: "the supervisor is updating",
      failedAt: new Date().toISOString(),
    });
    updating.report({ memoryHeldMib: RESERVATION_LIMIT });
    await world.settle();
    assert.deepEqual(offerState(world, offer.turnId), { state: "Offered", offer_sent: 0 });
    assert.equal((await world.session(moving.sessionId)).state, "Stopped");
    assert.equal(frozen.holds("TurnOffer"), false);

    frozen.report({ memoryHeldMib: RESERVATION_LIMIT, ...RECOVERED }, RECOVERED_DISK);
    await world.settle();
    assert.deepEqual(frozen.take("BoxTeardown"), { type: "BoxTeardown", sessionId: idle.sessionId, boxId: idle.boxId });
    await frozen.dropsIdleBox(idle);
    frozen.report({ memoryHeldMib: RESERVATION_LIMIT - BoxMemoryLimit.DefaultMib });
    await world.settle();
    assert.equal(frozen.takeOffer().turnId, offer.turnId);
  });

  test(`a setup offer that meets a heartbeat under the ${floor} floor during preparation keeps its wait and is offered once the host recovers`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1", { protocolVersion });
    const created = await world.fetch(
      world.owner,
      "POST",
      "/v1/secret-sets",
      JSON.stringify({ name: "setup", secrets: [] }),
    );
    const { secretSetId } = SecretSetSchema.parse(await created.json());

    const entry = gateNextSetupHostRead(t, world);
    const starting = world.fetch(world.owner, "POST", "/v1/claude-setups", JSON.stringify({ secretSetId }));
    await entry.reached;
    host.report(usage, diskRoom);
    await pressureStored(world, host.hostId);
    entry.open();
    const started = await starting;
    assert.equal(started.status, 200, await started.clone().text());
    const { claudeSetupId } = ClaudeSetupSchema.parse(await started.json());
    await world.settle();

    assert.equal(host.holds("ClaudeSetupBoxOffer"), false);
    assert.equal(
      world
        .tenantSql()
        .exec("SELECT COUNT(*) AS waits FROM claude_setup_waits WHERE claude_setup_id = ?", claudeSetupId)
        .one().waits,
      1,
    );

    host.report(RECOVERED, RECOVERED_DISK);
    await world.settle();
    assert.equal((await host.next("ClaudeSetupBoxOffer")).claudeSetupId, claudeSetupId);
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
