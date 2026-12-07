import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxMemoryLimit, ProblemSchema, StartedSessionSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { SETTINGS, World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

const BOX = BoxMemoryLimit.DefaultMib;
const FULL = DEFAULT_USAGE.memoryBudgetMib;

const placedOn = (world: World, sessionId: string): unknown => ({
  ...world.tenantSql().exec("SELECT state, host_id, box_id FROM sessions WHERE session_id = ?", sessionId).one(),
});

const offerSent = (world: World, turnId: string): unknown =>
  world.tenantSql().exec("SELECT offer_sent FROM turns WHERE turn_id = ?", turnId).one().offer_sent;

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
  const before = sessions.map((session) => placedOn(world, session.sessionId));

  host.report({ memoryBudgetMib: 3 * BOX });
  other.report({ memoryHeldMib: FULL - 1 });
  await world.settle();

  const offered = host.received("TurnOffer").map((offer) => ("turnId" in offer ? offer.turnId : null));
  assert.equal(offered.length, 1);
  assert.equal(other.holds("TurnOffer"), false);
  const waiting = held.flatMap((turnId, at) => (offered.includes(turnId) ? [] : [at]));
  assert.equal(waiting.length, 1);
  for (const at of waiting) {
    const turnId = held[at] ?? "";
    assert.equal((await world.turn(turnId)).state, "Offered");
    assert.equal(offerSent(world, turnId), 0);
    assert.deepEqual(placedOn(world, sessions[at]?.sessionId ?? ""), before[at]);
  }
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
  const before = sessions.map((session) => placedOn(world, session.sessionId));

  host.report({ memoryHeldMib: 0 });
  other.report({ memoryHeldMib: FULL - 1 });
  await world.settle();

  const evictions = [...host.received("SnapshotRequest"), ...host.received("BoxTeardown")];
  assert.equal(evictions.length, 1);
  assert.equal((await world.session(auto.session.sessionId)).state, "Stopping");
  for (const turnId of held) {
    assert.equal((await world.turn(turnId)).state, "Offered");
    assert.equal(offerSent(world, turnId), 0);
  }
  assert.deepEqual(
    sessions.map((session) => placedOn(world, session.sessionId)),
    before,
  );
  for (const placed of before) assert.equal((placed as { state: string }).state, "Stopped");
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
  assert.equal(offerSent(world, younger), 0);
});

test("a dispatch answering Offline requeues the held turn and places it on a second host in the same drain", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const closing = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await startBox(world, closing, personaId, "plan the work", "Auto");
  await world.subscribe(foreman.session, {
    prompt: "hand out the next step",
    goal: "the work is merged",
    events: ["TurnCompleted"],
    crewTags: ["crew:x"],
  });
  await closing.finishes(foreman.offer);
  await closing.dropsIdleBox(foreman.offer);
  const taking = await world.hostOnline("host-2");
  closing.report({ memoryHeldMib: FULL });
  await world.settle();
  const crew = await startBox(world, taking, personaId, "build part one", "Warm", ["crew:x"]);
  closing.report({ memoryHeldMib: 0 });
  await world.settle();
  closing.close();
  await world.settle();
  assert.equal(
    world.tenantSql().exec("SELECT state FROM sessions WHERE session_id = ?", foreman.session.sessionId).one().state,
    "Stopped",
  );

  await taking.finishes(crew.offer);

  assert.equal(closing.holds("TurnOffer"), false);
  const placed = taking.takeOffer();
  assert.equal(placed.sessionId, foreman.session.sessionId);
  const deliveries = world
    .tenantSql()
    .exec(
      "SELECT turn_id FROM turns WHERE session_id = ? AND turn_id != ?",
      foreman.session.sessionId,
      foreman.offer.turnId,
    )
    .toArray();
  assert.deepEqual(
    deliveries.map(({ turn_id }) => turn_id),
    [placed.turnId],
  );
  assert.notEqual(placed.boxId, foreman.offer.boxId);
  await taking.claims(placed);
  assert.equal((await world.turn(placed.turnId)).state, "Running");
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

test("a start on a host whose only room is a stopping box waits Queued and is not offered", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);
  const warm = await startBox(world, host, session.personaId, "hold the only box", "Warm");
  await host.finishes(warm.offer);
  host.report({ memoryBudgetMib: BOX });
  await world.settle();
  const stopped = await world.fetch(world.owner, "POST", `/v1/sessions/${warm.session.sessionId}/stop`);
  assert.equal(stopped.status, 200, await stopped.clone().text());
  assert.equal((await world.session(warm.session.sessionId)).state, "Stopping");

  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({
      personaId: session.personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "start more work",
    }),
  );
  await world.settle();

  assert.equal(started.status, 200, await started.clone().text());
  assert.equal(StartedSessionSchema.parse(await started.json()).session.state, "Queued");
  assert.equal(host.holds("TurnOffer"), false);
});
