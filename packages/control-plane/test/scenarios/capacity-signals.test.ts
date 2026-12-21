import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { ProblemSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE, type HostUsage } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

const UNDER_FLOOR = 4095;

const foremanIdleOnFullHost = async (
  t: TestContext,
  runningBox: boolean,
  auto: boolean,
  extraBox = false,
  full: Partial<HostUsage> | "Boxes" = { memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib, diskHeldMib: 100_000 },
) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await startBox(world, host, personaId, "plan the work", "Warm", ["role:foreman"]);
  const cold = await startBox(world, host, personaId, "wait for room", "Auto", ["crew:x"]);
  await host.finishes(cold.offer);
  await host.dropsIdleBox(cold.offer);
  assert.equal((await world.session(cold.session.sessionId)).state, "Stopped");
  const subscription = await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["StartRefused", "CapacityAvailable", "TurnCompleted"],
    crewTags: ["crew:x"],
  });
  await world.tick(1000);
  const crew = await startBox(world, host, personaId, "build the work", auto ? "Auto" : "Warm");
  if (!runningBox) await host.finishes(crew.offer);
  await world.tick(1000);
  const extra = extraBox ? await startBox(world, host, personaId, "build another box", "Warm") : null;
  if (extra !== null) await host.finishes(extra.offer);
  const box = Number(
    world.tenantSql().exec("SELECT box_memory_mib FROM personas WHERE persona_id = ?", personaId).one().box_memory_mib,
  );
  const boxes = extra === null ? 2 : 3;
  host.report({
    ...(full === "Boxes" ? { memoryBudgetMib: boxes * box, memoryHeldMib: 0, diskHeldMib: 100_000 } : full),
    memoryAvailableMib: UNDER_FLOOR,
  });
  await world.settle();
  const refuse = async (): Promise<void> => {
    const refused = await world.fetch(
      world.owner,
      "POST",
      `/v1/sessions/${cold.session.sessionId}/turns`,
      JSON.stringify({ prompt: "build more work" }),
    );
    assert.equal(refused.status, 409, await refused.clone().text());
    assert.equal(ProblemSchema.parse(await refused.json()).code, "PoolExhausted");
  };
  await refuse();
  await host.finishes(foreman.offer);
  const refusal = host.takeOffer();
  assert.match(refusal.prompt, /"event":"StartRefused"/);
  await host.claims(refusal);
  await host.finishes(refusal);
  assert.equal((await world.session(foreman.session.sessionId)).state, "Idle");

  const sql = world.tenantSql();
  const signals = (): number =>
    Number(
      sql
        .exec("SELECT COUNT(*) AS count FROM events WHERE json_extract(payload, '$.event') = 'CapacityAvailable'")
        .one().count,
    );
  assert.equal(signals(), 0);
  const takeCapacity = () => {
    const offer = host.takeOffer();
    assert.equal(offer.sessionId, subscription.sessionId);
    assert.match(offer.prompt, /"event":"CapacityAvailable"/);
    return offer;
  };
  const floor = async (memoryAvailableMib: number): Promise<void> => {
    host.report({ memoryAvailableMib });
    await world.settle();
  };
  return { world, host, personaId, crew, extra, refuse, signals, takeCapacity, floor };
};

test("clearing the floor offers capacity once and consumes the wait, and completion clears the signal", async (t) => {
  const { world, host, signals, takeCapacity, floor } = await foremanIdleOnFullHost(t, false, false, true, {});
  const before = world.tenantRowsWritten();
  await floor(DEFAULT_USAGE.memoryAvailableMib);
  assert.equal(world.tenantRowsWritten() - before, 31);
  assert.equal(signals(), 1);
  const first = takeCapacity();

  await floor(UNDER_FLOOR);
  const secondBefore = world.tenantRowsWritten();
  await floor(DEFAULT_USAGE.memoryAvailableMib);
  assert.equal(world.tenantRowsWritten() - secondBefore, 1);
  assert.equal(signals(), 1);
  assert.equal(host.holds("TurnOffer"), false);
  const sql = world.tenantSql();
  assert.equal(sql.exec("SELECT COUNT(*) AS count FROM subscription_room_signals").one().count, 1);
  await host.claims(first);
  await host.says({
    type: "TurnFailed",
    turnId: first.turnId,
    reason: "NotClaimed",
    detail: "The host lost the claim reply.",
    failedAt: new Date(Date.now()).toISOString(),
  });
  const reoffered = host.takeOffer();
  assert.equal(reoffered.turnId, first.turnId);
  await host.claims(reoffered);
  assert.equal(sql.exec("SELECT COUNT(*) AS count FROM subscription_room_waits").one().count, 0);
  assert.equal(sql.exec("SELECT COUNT(*) AS count FROM subscription_room_signals").one().count, 1);
  await host.finishes(reoffered);
  assert.equal(sql.exec("SELECT COUNT(*) AS count FROM subscription_room_signals").one().count, 0);
});

test("clearing the floor needs a wait, and a new refusal allows a later clearing to signal", async (t) => {
  const { host, refuse, signals, takeCapacity, floor } = await foremanIdleOnFullHost(t, false, false, true, {});
  await floor(DEFAULT_USAGE.memoryAvailableMib);
  const first = takeCapacity();
  await host.claims(first);
  await floor(UNDER_FLOOR);
  await floor(DEFAULT_USAGE.memoryAvailableMib);
  assert.equal(signals(), 1);
  await floor(UNDER_FLOOR);
  await refuse();
  await floor(DEFAULT_USAGE.memoryAvailableMib);
  assert.equal(signals(), 2);
  assert.equal(host.holds("TurnOffer"), false);
  await host.finishes(first);

  const events = (prompt: string): { event: string; eventId: number }[] =>
    prompt
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line));
  const [released] = events(first.prompt);
  const next = events(takeCapacity().prompt);
  assert.deepEqual(
    next.map(({ event }) => event),
    ["StartRefused", "CapacityAvailable"],
  );
  assert.ok((next[1]?.eventId ?? 0) > (released?.eventId ?? 0));
});

test("successive refusals are answered by successive clearings of the floor", async (t) => {
  const { host, refuse, signals, takeCapacity, floor } = await foremanIdleOnFullHost(t, false, false, false, {});
  await floor(DEFAULT_USAGE.memoryAvailableMib);
  assert.equal(signals(), 1);
  const first = takeCapacity();
  await host.claims(first);
  await host.finishes(first);
  await floor(UNDER_FLOOR);
  await refuse();
  const refusal = host.takeOffer();
  await host.claims(refusal);
  await host.finishes(refusal);
  await floor(DEFAULT_USAGE.memoryAvailableMib);
  assert.equal(signals(), 2);
  takeCapacity();
});

test("a host becoming Healthy emits one HostDegraded capacity signal", async (t) => {
  const { world, host, signals, takeCapacity } = await foremanIdleOnFullHost(t, true, false);
  const heartbeat = () => ({
    type: "Heartbeat",
    sentAt: new Date(Date.now()).toISOString(),
    usage: { ...DEFAULT_USAGE, diskHeldMib: 100_000 },
    diskAvailableMib: 500_000,
    diskFloorMib: 16_384,
    ...host.holding(),
    ack: host.carried().received,
    telemetry: { instruments: [], samples: [], turns: [] },
  });
  host.raw({ ...heartbeat(), health: "RateLimited" });
  await world.settle();
  assert.equal(signals(), 0);
  const before = world.tenantRowsWritten();
  host.raw({ ...heartbeat(), health: "Healthy" });
  await world.settle();
  assert.equal(signals(), 1);
  assert.equal(world.tenantRowsWritten() - before, 31);
  assert.match(takeCapacity().prompt, /"code":"HostDegraded"/);
  await host.beats();
  assert.equal(signals(), 1);
});

for (const presence of ["new host", "reconnect after grace"] as const) {
  test(`an idle Foreman receives one NoHostAvailable capacity signal on ${presence}`, async (t) => {
    const { world, host, signals } = await foremanIdleOnFullHost(t, false, false);
    if (presence === "reconnect after grace") {
      await host.closesSocket();
      await world.passes(world.settings.heartbeatDeadlineSeconds * 1000 + 1);
    }
    const before = world.tenantRowsWritten();
    const arrived =
      presence === "new host"
        ? await world.hostOnline("host-2")
        : await world.reconnect(host, { usage: DEFAULT_USAGE });
    await world.settle();
    assert.equal(signals(), 1);
    const signal = world
      .tenantSql()
      .exec(`
      SELECT json_extract(payload, '$.hostId') AS hostId, json_extract(payload, '$.code') AS code
      FROM events WHERE json_extract(payload, '$.event') = 'CapacityAvailable'`)
      .one();
    assert.deepEqual({ ...signal }, { hostId: arrived.hostId, code: "NoHostAvailable" });
    assert.equal(world.tenantRowsWritten() - before, presence === "new host" ? 38 : 36);
    await arrived.beats();
    assert.equal(signals(), 1);
  });
}
