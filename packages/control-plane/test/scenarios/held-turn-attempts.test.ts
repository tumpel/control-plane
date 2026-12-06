import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";

const FULL = DEFAULT_USAGE.memoryBudgetMib;

test("two capacity events at once place one held turn once", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const first = await world.hostOnline("host-1");
  const second = await world.hostOnline("host-2");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const started = first.holds("TurnOffer") ? first : second;
  const offer = started.takeOffer();
  await started.claims(offer);
  await started.finishes(offer);
  await started.dropsIdleBox(offer);
  first.report({ memoryHeldMib: FULL });
  second.report({ memoryHeldMib: FULL });
  await world.settle();
  const held = await world.sendTurn(session.sessionId, "continue work");
  assert.equal(first.holds("TurnOffer") || second.holds("TurnOffer"), false);

  const statement = Object.getPrototypeOf(world.db.prepare("SELECT 1"));
  const raw = statement.raw;
  const gated: (() => void)[] = [];
  t.mock.method(statement, "raw", function (this: { query: string }) {
    if (!this.query.includes('from "hosts" where') || gated.length === 2) return raw.call(this);
    const { promise, resolve } = Promise.withResolvers<void>();
    gated.push(resolve);
    if (gated.length === 2) for (const release of gated) release();
    return promise.then(() => raw.call(this));
  });
  first.report({ memoryHeldMib: 0 });
  second.report({ memoryHeldMib: 0 });
  await world.settle();

  assert.equal(gated.length, 2);
  const offers = [first, second].filter((host) => host.holds("TurnOffer")).map((host) => host.takeOffer());
  assert.deepEqual(
    offers.map(({ turnId }) => turnId),
    [held.turnId],
  );
  assert.equal(first.holds("TurnOffer") || second.holds("TurnOffer"), false);
});

test("a dispatch answering Degraded requeues the held turn and places it on a second host in the same drain", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const degraded = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const offer = degraded.takeOffer();
  await degraded.claims(offer);
  await degraded.finishes(offer);
  await degraded.dropsIdleBox(offer);
  const taking = await world.hostOnline("host-2");
  degraded.report({ memoryHeldMib: FULL });
  taking.report({ memoryHeldMib: FULL });
  await world.settle();
  const held = await world.sendTurn(session.sessionId, "continue work");
  assert.equal(degraded.holds("TurnOffer") || taking.holds("TurnOffer"), false);

  const statement = Object.getPrototypeOf(world.db.prepare("SELECT 1"));
  const raw = statement.raw;
  const gated: (() => void)[] = [];
  const { promise: secondDrain, resolve: secondDrainGated } = Promise.withResolvers<void>();
  t.mock.method(statement, "raw", function (this: { query: string }) {
    if (!this.query.includes('from "hosts" where') || gated.length === 2) return raw.call(this);
    const { promise, resolve } = Promise.withResolvers<void>();
    gated.push(resolve);
    if (gated.length === 2) secondDrainGated();
    return promise.then(() => raw.call(this));
  });
  degraded.report({ memoryHeldMib: 0 });
  while (gated.length === 0) await new Promise((resolve) => setImmediate(resolve));
  await world.hostGoneUnsettled(degraded.hostId);
  taking.report({ memoryHeldMib: 0 });
  await secondDrain;
  gated[0]?.();
  for (let turn = 0; turn < 1_000 && !taking.holds("TurnOffer"); turn++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(taking.holds("TurnOffer"), true, "the first drain placed the turn on the second host");
  const placed = taking.takeOffer();
  gated[1]?.();
  await world.settle();

  assert.equal(placed.turnId, held.turnId);
  assert.notEqual(placed.boxId, offer.boxId);
  assert.equal(degraded.holds("TurnOffer"), false);
  assert.equal(taking.holds("TurnOffer"), false);
  await taking.claims(placed);
  assert.equal((await world.turn(held.turnId)).state, "Running");
});
