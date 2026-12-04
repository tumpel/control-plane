import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxMemoryLimit, ProblemSchema, TurnSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

test("a send to a stopped session on a full host waits Offered and runs once a box frees", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);
  assert.equal((await world.session(session.sessionId)).state, "Stopped");
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();

  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "continue work" }),
  );
  assert.equal(sent.status, 200, await sent.clone().text());
  const turn = TurnSchema.parse(await sent.json());
  assert.equal(turn.state, "Offered");
  await world.passes(60_000);
  assert.equal(host.holds("TurnOffer"), false);
  assert.equal((await world.session(session.sessionId)).state, "Stopped");

  host.report({ memoryHeldMib: 0 });
  await world.settle();
  const offer = host.takeOffer();
  assert.equal(offer.turnId, turn.turnId);
  assert.notEqual(offer.boxId, first.boxId);
  await host.claims(offer);
  await host.finishes(offer);
  const read = await world.fetch(world.owner, "GET", `/v1/turns/${turn.turnId}`);
  assert.equal(TurnSchema.parse(await read.json()).state, "Completed");
});

test("a delivery to a stopped subscriber on a full host waits without counting a failure and runs once a box frees", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await startBox(world, host, personaId, "plan the epic", "Auto");
  const subscription = await world.subscribe(foreman.session, {
    prompt: "hand out the next step of the epic",
    goal: "the epic is merged",
    events: ["TurnCompleted"],
    crewTags: ["crew:epic"],
  });
  await host.finishes(foreman.offer);
  const crew = await startBox(world, host, personaId, "build part one", "Warm", ["crew:epic"]);
  await host.dropsIdleBox(foreman.offer);
  assert.equal((await world.session(foreman.session.sessionId)).state, "Stopped");
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();

  await host.finishes(crew.offer);
  await world.passes(60_000);
  assert.equal(host.holds("TurnOffer"), false);
  const waiting = await world.subscription(subscription.subscriptionId);
  assert.equal(waiting.state, "Active");
  assert.equal(waiting.deliveryFailuresInARow, 0);

  host.report({ memoryHeldMib: 0 });
  await world.settle();
  const delivery = host.takeOffer();
  assert.equal(delivery.sessionId, foreman.session.sessionId);
  assert.match(delivery.prompt, new RegExp(`"sessionId":"${crew.session.sessionId}"`));
  await host.claims(delivery);
  await host.finishes(delivery);
  const delivered = await world.subscription(subscription.subscriptionId);
  assert.equal(delivered.state, "Active");
  assert.equal(delivered.deliveryFailuresInARow, 0);
});

test("sends to a held session in one millisecond run in send order", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();

  const sent = [];
  for (const prompt of ["one", "two", "three", "four", "five"])
    sent.push(await world.sendTurn(session.sessionId, prompt));
  const turns = await Promise.all(sent.map(({ turnId }) => world.turn(turnId)));
  assert.equal(new Set(turns.map((turn) => turn.createdAt)).size, 1);

  host.report({ memoryHeldMib: 0 });
  await world.settle();
  for (const { turnId } of sent) {
    const offer = host.takeOffer();
    assert.equal(offer.turnId, turnId);
    await host.claims(offer);
    await host.finishes(offer);
  }
});

test("a held turn is cancelled, stopped or archived without reaching a host", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();

  const cancelled = await world.sendTurn(session.sessionId, "cancel me");
  const cancel = await world.fetch(world.owner, "POST", `/v1/turns/${cancelled.turnId}/cancel`);
  assert.equal(cancel.status, 200, await cancel.clone().text());
  assert.equal((await world.turn(cancelled.turnId)).state, "Failed");

  const stopped = await world.sendTurn(session.sessionId, "stop me");
  const plain = await world.fetch(world.owner, "POST", `/v1/sessions/${session.sessionId}/stop`);
  assert.equal(plain.status, 409);
  assert.equal(ProblemSchema.parse(await plain.json()).code, "TurnInFlight");
  const stop = await world.fetch(world.owner, "POST", `/v1/sessions/${session.sessionId}/stop?cancelTurn=true`);
  assert.equal(stop.status, 200, await stop.clone().text());
  assert.equal((await world.turn(stopped.turnId)).state, "Failed");
  assert.equal((await world.session(session.sessionId)).state, "Stopped");

  const archived = await world.sendTurn(session.sessionId, "archive me");
  const archive = await world.fetch(world.owner, "POST", `/v1/sessions/${session.sessionId}/archive`);
  assert.equal(archive.status, 200, await archive.clone().text());
  assert.equal((await world.turn(archived.turnId)).state, "Failed");

  host.report({ memoryHeldMib: 0 });
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
  assert.equal(host.holds("BoxTeardown"), false);
  assert.equal(host.holds("BoxDiscard"), false);
});

test("a held turn survives the revocation of its old host and is offered on another", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const old = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = old.takeOffer();
  await old.claims(first);
  await old.finishes(first);
  await old.dropsIdleBox(first);
  old.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  const other = await world.hostOnline("host-2");
  other.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();

  const sent = await world.sendTurn(session.sessionId, "continue work");
  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${old.hostId}/revoke`);
  assert.equal(revoked.status, 200, await revoked.clone().text());
  assert.equal((await world.turn(sent.turnId)).state, "Offered");

  other.report({ memoryHeldMib: 0 });
  await world.settle();
  assert.equal(other.takeOffer().turnId, sent.turnId);
});

test("a send whose box is larger than every host's whole memory budget is refused at once", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);
  host.report({ memoryBudgetMib: BoxMemoryLimit.DefaultMib - 1 });
  await world.settle();

  const refused = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "never fits" }),
  );
  assert.equal(refused.status, 409);
  assert.equal(ProblemSchema.parse(await refused.json()).code, "PoolExhausted");
});

test("a held turn is offered once when another session's box is gone, with reported usage unchanged", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.report({ memoryBudgetMib: BoxMemoryLimit.DefaultMib });
  await world.settle();
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);
  const warm = await startBox(world, host, session.personaId, "hold the only box", "Warm");
  await host.finishes(warm.offer);

  const sent = await world.sendTurn(session.sessionId, "continue work");
  assert.equal(host.holds("TurnOffer"), false);
  await host.dropsIdleBox(warm.offer);
  assert.equal(host.takeOffer().turnId, sent.turnId);
  await host.beats();
  assert.equal(host.holds("TurnOffer"), false);
});
