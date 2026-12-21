import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxMemoryLimit, StartedSessionSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { SETTINGS, World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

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
