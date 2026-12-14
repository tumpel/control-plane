import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BoxMemoryLimit, ProblemSchema, TurnSchema } from "@tumpel/schemas";
import { z } from "zod";
import { request } from "./harness/server.ts";
import { failsSnapshot, SnapshotRequestSchema } from "./harness/snapshot-chunks.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { SETTINGS, World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

const BOX = BoxMemoryLimit.DefaultMib;
const FULL = DEFAULT_USAGE.memoryBudgetMib;

const stoppedOnFullHost = async (t: TestContext) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);
  assert.equal((await world.session(session.sessionId)).state, "Stopped");
  host.report({ memoryHeldMib: FULL });
  await world.settle();
  return { world, host, session, first };
};

const subscriberOnFullHost = async (t: TestContext) => {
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
  host.report({ memoryHeldMib: FULL });
  await world.settle();
  const turnsOf = (sessionId: string): { turn_id: string; state: string }[] =>
    z
      .object({ turn_id: z.string(), state: z.string() })
      .array()
      .parse(
        world
          .tenantSql()
          .exec("SELECT turn_id, state FROM turns WHERE session_id = ? ORDER BY created_at, rowid", sessionId)
          .toArray(),
      );
  return { world, host, personaId, foreman, subscription, crew, turnsOf };
};

test("a send to a stopped session on a full host waits Offered and runs once a box frees", async (t) => {
  const { world, host, session, first } = await stoppedOnFullHost(t);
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

  host.report({ memoryHeldMib: 0 });
  await world.settle();
  const offer = host.takeOffer();
  assert.equal(offer.turnId, turn.turnId);
  assert.notEqual(offer.boxId, first.boxId);
  await host.claims(offer);
  await host.finishes(offer);
  assert.equal((await world.turn(turn.turnId)).state, "Completed");
});

test("a delivery to a stopped subscriber on a full host waits without counting a failure and runs once a box frees", async (t) => {
  const { world, host, foreman, subscription, crew } = await subscriberOnFullHost(t);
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
  assert.equal((await world.subscription(subscription.subscriptionId)).deliveryFailuresInARow, 0);
});

test("sends to a held session in one millisecond stay cancellable, then fold into the head in send order once room frees", async (t) => {
  const { world, host, session } = await stoppedOnFullHost(t);
  const sent = [];
  for (const prompt of ["one", "two", "three", "four", "five"])
    sent.push(await world.sendTurn(session.sessionId, prompt));
  const turns = await Promise.all(sent.map(({ turnId }) => world.turn(turnId)));
  assert.equal(new Set(turns.map((turn) => turn.createdAt)).size, 1);
  const [head, cancelled, ...rest] = sent;
  if (head === undefined || cancelled === undefined) throw new Error("five sends were made");
  const cancel = await world.fetch(world.owner, "POST", `/v1/turns/${cancelled.turnId}/cancel`);
  assert.equal(cancel.status, 200, await cancel.clone().text());

  host.report({ memoryHeldMib: 0 });
  await world.settle();
  const offer = host.takeOffer();
  assert.equal(offer.turnId, head.turnId);
  assert.equal(
    offer.prompt,
    [
      `Prompt from a send, turn ${head.turnId}:\none`,
      ...rest.map(({ turnId }, at) => `Prompt from a send, turn ${turnId}:\n${["three", "four", "five"][at]}`),
    ].join("\n\n---\n\n"),
  );
  assert.equal(host.holds("TurnOffer"), false);
});

test("a held send is cancelled alone, by a stop or by an archive, and never reaches a host", async (t) => {
  const { world, host, session } = await stoppedOnFullHost(t);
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

  const archived = await world.sendTurn(session.sessionId, "archive me");
  const archive = await world.fetch(world.owner, "POST", `/v1/sessions/${session.sessionId}/archive`);
  assert.equal(archive.status, 200, await archive.clone().text());
  assert.equal((await world.turn(archived.turnId)).state, "Failed");

  host.report({ memoryHeldMib: 0 });
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
  assert.equal(host.holds("BoxTeardown"), false);
});

test("a held delivery ends at a pause and at a delete, and is never offered", async (t) => {
  const { world, host, foreman, subscription, crew, turnsOf } = await subscriberOnFullHost(t);
  const path = `/v1/subscriptions/${subscription.subscriptionId}`;
  await host.finishes(crew.offer);
  const [, paused] = turnsOf(foreman.session.sessionId);
  assert.equal(paused?.state, "Offered");
  const pause = await world.fetch(world.owner, "POST", `${path}/pause`, JSON.stringify({ message: "hold on" }));
  assert.equal(pause.status, 200, await pause.clone().text());
  assert.equal((await world.turn(paused.turn_id)).state, "Failed");

  const resume = await world.fetch(world.owner, "POST", `${path}/resume`);
  assert.equal(resume.status, 200, await resume.clone().text());
  const [, , deleted] = turnsOf(foreman.session.sessionId);
  assert.equal(deleted?.state, "Offered");
  const remove = await world.fetch(world.owner, "DELETE", path);
  assert.equal(remove.status, 204, await remove.clone().text());
  assert.equal((await world.turn(deleted.turn_id)).state, "Failed");

  host.report({ memoryHeldMib: 0 });
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
});

test("a cancelling stop of a held delivery queues no replacement, and the next crew event delivers the same batch", async (t) => {
  const { world, host, personaId, foreman, subscription, crew, turnsOf } = await subscriberOnFullHost(t);
  await host.finishes(crew.offer);
  const stop = await world.fetch(world.owner, "POST", `/v1/sessions/${foreman.session.sessionId}/stop?cancelTurn=true`);
  assert.equal(stop.status, 200, await stop.clone().text());
  assert.deepEqual(
    turnsOf(foreman.session.sessionId).map((turn) => turn.state),
    ["Completed", "Failed"],
  );
  assert.equal((await world.subscription(subscription.subscriptionId)).deliveryFailuresInARow, 0);

  host.report({ memoryHeldMib: 0 });
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
  const second = await startBox(world, host, personaId, "build part two", "Warm", ["crew:epic"]);
  await host.finishes(second.offer);
  const delivery = host.takeOffer();
  assert.equal(delivery.sessionId, foreman.session.sessionId);
  assert.match(delivery.prompt, new RegExp(`"sessionId":"${crew.session.sessionId}"`));
  assert.match(delivery.prompt, new RegExp(`"sessionId":"${second.session.sessionId}"`));
});

test("archiving a subscriber with a held delivery queues no replacement and counts no failure", async (t) => {
  const { world, host, foreman, subscription, crew, turnsOf } = await subscriberOnFullHost(t);
  await host.finishes(crew.offer);
  const archive = await world.fetch(world.owner, "POST", `/v1/sessions/${foreman.session.sessionId}/archive`);
  assert.equal(archive.status, 200, await archive.clone().text());
  assert.deepEqual(
    turnsOf(foreman.session.sessionId).map((turn) => turn.state),
    ["Completed", "Failed"],
  );
  assert.equal((await world.subscription(subscription.subscriptionId)).deliveryFailuresInARow, 0);
  host.report({ memoryHeldMib: 0 });
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
});

test("an archive rolls back both subscription ends and held deliveries when the second end fails", async (t) => {
  const { world, host, foreman, subscription: first, crew, turnsOf } = await subscriberOnFullHost(t);
  const second = await world.subscribe(foreman.session, {
    prompt: "review the same crew event",
    goal: "all work is reviewed",
    events: ["TurnCompleted"],
    crewTags: ["crew:epic"],
  });
  await host.finishes(crew.offer);
  const states = () => turnsOf(foreman.session.sessionId).map((turn) => turn.state);
  const deliveries = () =>
    world
      .tenantSql()
      .exec(
        "SELECT turn_id FROM subscription_turns WHERE subscription_id IN (?, ?) ORDER BY turn_id",
        first.subscriptionId,
        second.subscriptionId,
      )
      .toArray();
  assert.deepEqual(states(), ["Completed", "Offered", "Offered"]);
  const pending = deliveries();
  assert.equal(pending.length, 2);
  world.tenantSql().exec(`CREATE TRIGGER reject_second_subscription_end BEFORE INSERT ON subscription_ends
    WHEN (SELECT COUNT(*) FROM subscription_ends) = 1
    BEGIN SELECT RAISE(ABORT, 'second subscription end refused'); END`);
  const logged = t.mock.method(console, "error");

  const failed = await world.fetch(world.owner, "POST", `/v1/sessions/${foreman.session.sessionId}/archive`);

  assert.equal(failed.status, 500, await failed.clone().text());
  assert.equal(ProblemSchema.parse(await failed.json()).code, "UnexpectedFault");
  const fault = logged.mock.calls.find((call) => call.arguments[0] === "UnexpectedFault")?.arguments[1];
  assert.match(String(fault), /second subscription end refused/);
  assert.equal((await world.session(foreman.session.sessionId)).state, "Stopped");
  assert.equal((await world.subscription(first.subscriptionId)).state, "Active");
  assert.equal((await world.subscription(second.subscriptionId)).state, "Active");
  assert.deepEqual(states(), ["Completed", "Offered", "Offered"]);
  assert.deepEqual(deliveries(), pending);

  world.tenantSql().exec("DROP TRIGGER reject_second_subscription_end");
  const archived = await world.fetch(world.owner, "POST", `/v1/sessions/${foreman.session.sessionId}/archive`);
  assert.equal(archived.status, 200, await archived.clone().text());
  for (const { subscriptionId } of [first, second]) {
    const ended = await world.subscription(subscriptionId);
    assert.equal(ended.state === "Ended" ? ended.reason : ended.state, "SessionArchived");
  }
  assert.deepEqual(states(), ["Completed", "Failed", "Failed"]);
  assert.deepEqual(deliveries(), []);
  host.report({ memoryHeldMib: 0 });
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
});

test("a delivery held while its only host is stale is offered once when the host heartbeats again on the same socket", async (t) => {
  const { world, host, foreman, subscription, crew } = await subscriberOnFullHost(t);
  host.report({ memoryHeldMib: 0 });
  host.quiet();
  await world.passes(SETTINGS.heartbeatDeadlineSeconds * 1000 + 1);
  await host.finishes(crew.offer);
  assert.equal(host.holds("TurnOffer"), false);
  assert.equal((await world.subscription(subscription.subscriptionId)).deliveryFailuresInARow, 0);

  await host.beats();
  assert.equal(host.takeOffer().sessionId, foreman.session.sessionId);
  await host.beats();
  assert.equal(host.holds("TurnOffer"), false);
});

test("a send held by full memory and disk stays held when memory frees and is offered when disk frees", async (t) => {
  const { world, host, session } = await stoppedOnFullHost(t);
  host.report({ diskHeldMib: DEFAULT_USAGE.diskBudgetMib, memoryHeldMib: FULL - 1 });
  await world.settle();
  const sent = await world.sendTurn(session.sessionId, "continue work");

  host.report({ memoryHeldMib: 0 });
  await world.settle();
  assert.equal((await world.turn(sent.turnId)).state, "Offered");
  assert.equal(host.holds("TurnOffer"), false);

  host.report({ diskHeldMib: 0, memoryHeldMib: 1 });
  await world.settle();
  assert.equal(host.takeOffer().turnId, sent.turnId);
});

test("a resumed turn whose eviction fails is released by its host's heartbeat and offered on another host that freed room before", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.report({ memoryBudgetMib: BOX });
  await world.settle();
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);
  await world.startSession({ prompt: "keep work on the box", tags: [] });
  const idle = host.takeOffer();
  await host.claims(idle);
  await host.completes(idle);
  await failsSnapshot(host, SnapshotRequestSchema.parse(host.take("SnapshotRequest")).snapshotId);
  await failsSnapshot(host, SnapshotRequestSchema.parse(host.take("SnapshotRequest")).snapshotId);
  const other = await world.hostOnline("host-2");
  other.report({ memoryHeldMib: FULL });
  await world.settle();

  const sent = await world.sendTurn(session.sessionId, "continue work");
  await failsSnapshot(host, SnapshotRequestSchema.parse(host.take("SnapshotRequest")).snapshotId);
  other.report({ memoryHeldMib: 0 });
  await world.settle();
  assert.equal(other.holds("TurnOffer"), false);

  await host.beats();
  assert.equal(other.takeOffer().turnId, sent.turnId);
});

test("a held head cancelled while the capacity wake places it exposes the next head to the same wake", async (t) => {
  const { world, host, session } = await stoppedOnFullHost(t);
  const cancelled = await world.sendTurn(session.sessionId, "cancel me");
  const next = await world.sendTurn(session.sessionId, "run me");
  let answered = (_: Response): void => undefined;
  const cancel = new Promise<Response>((resolve) => {
    answered = resolve;
  });
  const statement = Object.getPrototypeOf(world.db.prepare("SELECT 1"));
  const raw = statement.raw;
  let gated = false;
  t.mock.method(statement, "raw", function (this: { query: string }) {
    if (gated || !this.query.includes('from "hosts" left join "host_guest_protocols"')) return raw.call(this);
    gated = true;
    const headers = { authorization: `Bearer ${world.owner.token}` };
    request(`${world.origin}/v1/turns/${cancelled.turnId}/cancel`, { method: "POST", headers }).then(answered);
    return cancel.then(() => raw.call(this));
  });

  host.report({ memoryHeldMib: 0 });
  await world.settle();
  assert.equal((await cancel).status, 200);
  assert.equal((await world.turn(cancelled.turnId)).state, "Failed");
  assert.equal(host.takeOffer().turnId, next.turnId);
  assert.equal(host.holds("TurnOffer"), false);
});

test("a send whose box is larger than every host's whole memory budget is refused at once", async (t) => {
  const { world, host, session } = await stoppedOnFullHost(t);
  host.report({ memoryBudgetMib: BOX - 1, memoryHeldMib: 0 });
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

test("a box disk larger than every host's whole disk budget is refused at send, and a held turn fails PoolExhausted", async (t) => {
  const { world, host, session } = await stoppedOnFullHost(t);
  host.report({ diskBudgetMib: 20_000, memoryHeldMib: FULL - 1 });
  await world.settle();
  const refused = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "never fits" }),
  );
  assert.equal(refused.status, 409);
  assert.equal(ProblemSchema.parse(await refused.json()).code, "PoolExhausted");

  host.report({ diskBudgetMib: DEFAULT_USAGE.diskBudgetMib, memoryHeldMib: FULL });
  await world.settle();
  const sent = await world.sendTurn(session.sessionId, "continue work");
  host.report({ diskBudgetMib: 20_000, diskHeldMib: 1, memoryHeldMib: FULL - 1 });
  await world.settle();
  host.report({ memoryHeldMib: 0 });
  await world.settle();
  const failed = await world.turn(sent.turnId);
  assert.equal(failed.state, "Failed");
  assert.equal("reason" in failed ? failed.reason : null, "PoolExhausted");
});

test("a held turn fails PoolExhausted when its only host is revoked", async (t) => {
  const { world, host, session } = await stoppedOnFullHost(t);
  const sent = await world.sendTurn(session.sessionId, "continue work");
  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`);
  assert.equal(revoked.status, 200, await revoked.clone().text());
  const failed = await world.turn(sent.turnId);
  assert.equal(failed.state, "Failed");
  assert.equal("reason" in failed ? failed.reason : null, "PoolExhausted");
});

test("a held turn survives the revocation of its old host and is offered on another", async (t) => {
  const { world, host, session } = await stoppedOnFullHost(t);
  const other = await world.hostOnline("host-2");
  other.report({ memoryHeldMib: FULL });
  await world.settle();
  const sent = await world.sendTurn(session.sessionId, "continue work");
  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`);
  assert.equal(revoked.status, 200, await revoked.clone().text());
  assert.equal((await world.turn(sent.turnId)).state, "Offered");

  other.report({ memoryHeldMib: 0 });
  await world.settle();
  assert.equal(other.takeOffer().turnId, sent.turnId);
});

test("a held turn is offered once when another session's box is gone, with reported usage unchanged", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.report({ memoryBudgetMib: BOX });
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

test("a delivery to an idle subscriber is offered by the end of the request that queued it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await startBox(world, host, personaId, "plan the epic", "Warm");
  await world.subscribe(foreman.session, {
    prompt: "hand out the next step of the epic",
    goal: "the epic is merged",
    events: ["TurnCompleted"],
    crewTags: ["crew:epic"],
  });
  await host.finishes(foreman.offer);
  const crew = await startBox(world, host, personaId, "build part one", "Warm", ["crew:epic"]);
  await host.finishes(crew.offer);
  assert.equal(host.takeOffer().sessionId, foreman.session.sessionId);
});

test("while a turn is held, a forwarded unchanged heartbeat reads the hosts once and places nothing, and a read places nothing", async (t) => {
  const { world, host, session } = await stoppedOnFullHost(t);
  await world.sendTurn(session.sessionId, "continue work");
  const prepare = world.db.prepare.bind(world.db);
  let placements = 0;
  t.mock.method(world.db, "prepare", (query: string) => {
    if (query.includes('from "hosts" left join "host_guest_protocols"')) placements += 1;
    return prepare(query);
  });
  const exec = t.mock.method(world.tenantSql(), "exec");
  await host.beats();
  const read = await world.fetch(world.owner, "GET", `/v1/sessions/${session.sessionId}`);
  assert.equal(read.status, 200);
  assert.equal(placements, 1);
  assert.equal(
    exec.mock.calls.reduce((sum, call) => sum + (call.result?.toArray().length ?? 0), 0),
    11,
  );
  assert.equal(host.holds("TurnOffer"), false);
});
