import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxMemoryLimit } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { SETTINGS, World } from "./harness/world.ts";
import { startBox } from "./signal-fixtures.ts";

const BOX = BoxMemoryLimit.DefaultMib;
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

  first.report({ memoryHeldMib: 0 });
  second.report({ memoryHeldMib: 0 });
  await world.settle();

  const offers = [first, second].filter((host) => host.holds("TurnOffer")).map((host) => host.takeOffer());
  assert.deepEqual(
    offers.map(({ turnId }) => turnId),
    [held.turnId],
  );
  assert.equal(first.holds("TurnOffer") || second.holds("TurnOffer"), false);
});

test("two drains at once with room for one box place one of two held turns", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const other = await world.hostOnline("host-2");
  other.report({ memoryHeldMib: FULL });
  await world.settle();
  const sessions = [];
  for (const prompt of ["start one", "start two"]) {
    const session = await world.startSession({ prompt, tags: [] });
    const offer = host.takeOffer();
    await host.claims(offer);
    await host.finishes(offer);
    await host.dropsIdleBox(offer);
    sessions.push(session);
  }
  const personaId = sessions[0]?.personaId;
  assert.ok(personaId);
  for (const prompt of ["hold one box", "hold another box"]) {
    const warm = await startBox(world, host, personaId, prompt, "Warm");
    await host.finishes(warm.offer);
  }
  host.report({ memoryBudgetMib: 2 * BOX });
  await world.settle();
  const held: string[] = [];
  for (const session of sessions) held.push((await world.sendTurn(session.sessionId, "continue work")).turnId);
  assert.equal(host.holds("TurnOffer") || other.holds("TurnOffer"), false);

  host.report({ memoryBudgetMib: 3 * BOX });
  other.report({ memoryHeldMib: FULL - 1 });
  await world.settle();

  const offered = host.received("TurnOffer").map((offer) => ("turnId" in offer ? offer.turnId : null));
  assert.equal(offered.length, 1);
  assert.equal(other.holds("TurnOffer"), false);
  const waiting = held.filter((turnId) => !offered.includes(turnId));
  assert.equal(waiting.length, 1);
  for (const turnId of waiting) assert.equal((await world.turn(turnId)).state, "Offered");
});

test("held turns that need an eviction evict one box once and the older turn runs after its BoxGone", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const other = await world.hostOnline("host-2");
  other.report({ memoryHeldMib: FULL });
  await world.settle();
  const sessions = [];
  for (const prompt of ["start one", "start two"]) {
    const session = await world.startSession({ prompt, tags: [] });
    const offer = host.takeOffer();
    await host.claims(offer);
    await host.finishes(offer);
    await host.dropsIdleBox(offer);
    sessions.push(session);
  }
  const personaId = sessions[0]?.personaId;
  assert.ok(personaId);
  const auto = await startBox(world, host, personaId, "auto work", "Auto");
  host.report({ memoryBudgetMib: BOX, memoryHeldMib: 100 });
  await world.settle();
  const held: string[] = [];
  for (const session of sessions) held.push((await world.sendTurn(session.sessionId, "continue work")).turnId);
  const [older, younger] = held;
  assert.ok(older !== undefined && younger !== undefined);
  await host.finishes(auto.offer);
  assert.equal(host.holds("TurnOffer"), false);

  host.report({ memoryHeldMib: 0 });
  other.report({ memoryHeldMib: FULL - 1 });
  await world.settle();

  const evictions = [...host.received("SnapshotRequest"), ...host.received("BoxTeardown")];
  assert.equal(evictions.length, 1);
  assert.equal((await world.session(auto.session.sessionId)).state, "Stopping");
  const unsent = (turnId: string): unknown =>
    world.tenantSql().exec("SELECT offer_sent FROM turns WHERE turn_id = ?", turnId).one().offer_sent;
  for (const turnId of held) {
    assert.equal((await world.turn(turnId)).state, "Offered");
    assert.equal(unsent(turnId), 0);
  }
  assert.equal(host.holds("TurnOffer") || other.holds("TurnOffer"), false);

  if (host.holds("SnapshotRequest")) await host.answersSnapshot(auto.session.sessionId);
  await host.dropsIdleBox(auto.offer);
  const placed = host.takeOffer();
  assert.equal(placed.turnId, older);
  assert.notEqual(placed.boxId, auto.offer.boxId);
  assert.equal(host.holds("TurnOffer") || other.holds("TurnOffer"), false);
  await host.claims(placed);
  assert.equal((await world.turn(older)).state, "Running");
  assert.equal((await world.turn(younger)).state, "Offered");
  assert.equal(unsent(younger), 0);
});

test("a dispatch answering Offline requeues the held turn and places it on a second host in the same drain", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const closing = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const offer = closing.takeOffer();
  await closing.claims(offer);
  await closing.finishes(offer);
  await closing.dropsIdleBox(offer);
  const taking = await world.hostOnline("host-2");
  closing.report({ memoryHeldMib: FULL });
  taking.report({ memoryHeldMib: FULL });
  await world.settle();
  const held = await world.sendTurn(session.sessionId, "continue work");

  closing.report({ memoryHeldMib: 0 });
  closing.close();
  await world.settle();
  assert.equal(closing.holds("TurnOffer"), false);
  assert.equal((await world.turn(held.turnId)).state, "Offered");
  assert.equal(taking.holds("TurnOffer"), false);

  taking.report({ memoryHeldMib: 0 });
  await taking.arrives("TurnOffer");
  const placed = taking.takeOffer();
  assert.equal(placed.turnId, held.turnId);
  assert.notEqual(placed.boxId, offer.boxId);
  await taking.claims(placed);
  assert.equal((await world.turn(held.turnId)).state, "Running");
});

test("a dispatch answering Degraded on an Idle session leaves it Idle with the turn held", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  const queued = await world.sendTurn(session.sessionId, "continue work");
  host.quiet();
  await world.passes(SETTINGS.heartbeatDeadlineSeconds * 1000 + 1);

  await host.finishes(offer);

  const sql = world.tenantSql();
  assert.equal(sql.exec("SELECT state FROM sessions WHERE session_id = ?", session.sessionId).one().state, "Idle");
  assert.deepEqual(
    { ...sql.exec("SELECT state, offer_sent FROM turns WHERE turn_id = ?", queued.turnId).one() },
    { state: "Offered", offer_sent: 0 },
  );
  assert.equal(host.holds("TurnOffer"), false);
});
