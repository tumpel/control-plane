import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

const foremanBusyOnFullHost = async (t: TestContext) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const persona = await mcpPersona(world);
  const { session: foreman, offer: foremanTurn } = await startBox(world, host, persona, "plan the work", "Warm", [
    "crew:y",
  ]);
  const subscription = await world.subscribe(foreman, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["StartRefused", "CapacityAvailable", "TurnCompleted"],
    crewTags: ["crew:x"],
  });
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();
  return { world, host, foreman, foremanTurn, subscription };
};

const refusalOf = (foreman: { sessionId: string; personaId: string; model: string }, turnId: string) => ({
  tenantId: TENANT_ID,
  refusal: { code: "NoCredential", detail: "The persona has no credential." },
  caller: { kind: "Turn", sessionId: foreman.sessionId, turnId },
  personaId: foreman.personaId,
  model: foreman.model,
  requestedTags: [],
  now: Date.now(),
});

const counts = (world: World, subscriptionId: string) => {
  const sql = world.tenantSql();
  return {
    deliveries: (): number =>
      Number(
        sql.exec("SELECT COUNT(*) AS count FROM subscription_turns WHERE subscription_id = ?", subscriptionId).one()
          .count,
      ),
    events: (): number => Number(sql.exec("SELECT COUNT(*) AS count FROM events").one().count),
  };
};

test("a busy Foreman queues one delivery on a refusal and writes only the event and its count on repeats", async (t) => {
  const { world, host, foreman, foremanTurn, subscription } = await foremanBusyOnFullHost(t);
  const { deliveries, events } = counts(world, subscription.subscriptionId);
  const input = refusalOf(foreman, foremanTurn.turnId);
  const initialRows = events();
  const initialMeter = world.tenantRowsWritten();
  assert.deepEqual(await world.call("recordStartRefusal", input), { kind: "Recorded" });
  assert.equal(world.tenantRowsWritten() - initialMeter, 11);
  assert.equal(events() - initialRows, 1);
  assert.equal(deliveries(), 1);
  assert.equal(host.holds("TurnOffer"), false);

  for (let repeat = 1; repeat <= 5; repeat++) {
    const before = world.tenantRowsWritten();
    const rows = events();
    assert.deepEqual(await world.call("recordStartRefusal", input), { kind: "Recorded" });
    assert.equal(world.tenantRowsWritten() - before, 3);
    assert.equal(events() - rows, 1);
    assert.equal(deliveries(), 1);
  }
  const beforePerson = world.tenantRowsWritten();
  const personRows = events();
  assert.deepEqual(
    await world.call("recordStartRefusal", {
      ...input,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      requestedTags: ["crew:x"],
    }),
    { kind: "Recorded" },
  );
  assert.equal(world.tenantRowsWritten() - beforePerson, 3);
  assert.equal(events() - personRows, 1);
  assert.equal(deliveries(), 1);
  const refusals = world
    .tenantSql()
    .exec("SELECT start_refusals_in_a_row FROM subscriptions WHERE subscription_id = ?", subscription.subscriptionId)
    .one();
  assert.equal(refusals.start_refusals_in_a_row, 7);
});

test("a refusal delivery keeps its prompt and cursor across a host retry and a repeated claim", async (t) => {
  const { world, host, foreman, foremanTurn, subscription } = await foremanBusyOnFullHost(t);
  const sql = world.tenantSql();
  assert.deepEqual(await world.call("recordStartRefusal", refusalOf(foreman, foremanTurn.turnId)), {
    kind: "Recorded",
  });
  const refusalId = sql.exec("SELECT MAX(event_id) AS id FROM events").one().id;

  await host.finishes(foremanTurn);
  const first = host.takeOffer();
  assert.equal(first.sessionId, foreman.sessionId);
  assert.match(first.prompt, /"code":"NoCredential"/);
  const cursorAfterCompose = (await world.subscription(subscription.subscriptionId)).cursorEventId;
  assert.equal(cursorAfterCompose, subscription.cursorEventId);

  await host.says({
    type: "TurnFailed",
    turnId: first.turnId,
    reason: "Undelivered",
    detail: "The host refused the offer.",
    failedAt: new Date(Date.now()).toISOString(),
  });
  const retried = host.takeOffer();
  assert.equal(retried.sessionId, foreman.sessionId);
  assert.notEqual(retried.turnId, first.turnId);
  assert.equal(retried.prompt, first.prompt);
  assert.equal((await world.subscription(subscription.subscriptionId)).cursorEventId, cursorAfterCompose);

  const state = () =>
    sql
      .exec(
        "SELECT cursor_event_id, start_refusals_in_a_row FROM subscriptions WHERE subscription_id = ?",
        subscription.subscriptionId,
      )
      .one();
  const claimBefore = world.tenantRowsWritten();
  await host.claims(retried);
  assert.equal(world.tenantRowsWritten() - claimBefore, 10);
  assert.deepEqual({ ...state() }, { cursor_event_id: cursorAfterCompose, start_refusals_in_a_row: 1 });

  await host.says({
    type: "TurnFailed",
    turnId: retried.turnId,
    reason: "NotClaimed",
    detail: "The host lost the claim reply.",
    failedAt: new Date(Date.now()).toISOString(),
  });
  assert.equal((await world.turn(retried.turnId)).state, "Offered");
  const repeatBefore = world.tenantRowsWritten();
  await host.claims(retried);
  assert.equal(world.tenantRowsWritten() - repeatBefore, 10);
  assert.deepEqual({ ...state() }, { cursor_event_id: cursorAfterCompose, start_refusals_in_a_row: 1 });
  await host.finishes(retried);
  assert.deepEqual({ ...state() }, { cursor_event_id: refusalId, start_refusals_in_a_row: 1 });
});

test("refusal routing uses refused tags and an unmatched refusal counts nothing", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const persona = await mcpPersona(world);
  const foreman = await startBox(world, host, persona, "plan the work", "Warm");
  await host.finishes(foreman.offer);
  const subscription = await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["StartRefused", "TurnCompleted"],
    crewTags: ["crew:y"],
  });
  const caller = await startBox(world, host, persona, "build some work", "Warm", ["crew:y"]);
  const sql = world.tenantSql();
  const before = world.tenantRowsWritten();
  assert.deepEqual(
    await world.call("recordStartRefusal", {
      tenantId: TENANT_ID,
      refusal: { code: "ModelUnsupported", detail: "The model is unavailable." },
      caller: { kind: "Turn", sessionId: caller.session.sessionId, turnId: caller.offer.turnId },
      personaId: persona,
      model: "unsupported",
      requestedTags: ["crew:x"],
      now: Date.now(),
    }),
    { kind: "Recorded" },
  );
  assert.equal(world.tenantRowsWritten() - before, 2);
  assert.equal(sql.exec("SELECT COUNT(*) AS count FROM subscription_turns").one().count, 0);
  assert.equal(host.holds("TurnOffer"), false);

  await host.finishes(caller.offer);
  const ordinary = host.takeOffer();
  assert.equal(ordinary.sessionId, foreman.session.sessionId);
  assert.match(ordinary.prompt, /"event":"TurnCompleted"/);
  assert.doesNotMatch(ordinary.prompt, /StartRefused/);
  const eventId = sql
    .exec(
      "SELECT event_id FROM events WHERE json_extract(payload, '$.event') = 'TurnCompleted' ORDER BY event_id DESC LIMIT 1",
    )
    .one().event_id;
  const claimBefore = world.tenantRowsWritten();
  await host.claims(ordinary);
  assert.equal(world.tenantRowsWritten() - claimBefore, 10);
  await host.finishes(ordinary);
  const state = sql
    .exec(
      "SELECT cursor_event_id, start_refusals_in_a_row FROM subscriptions WHERE subscription_id = ?",
      subscription.subscriptionId,
    )
    .one();
  assert.deepEqual({ ...state }, { cursor_event_id: eventId, start_refusals_in_a_row: 0 });
});

test("a subscription without crew tags does not count another Foreman's refusals", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const persona = await mcpPersona(world);
  const untagged = await startBox(world, host, persona, "watch the tenant", "Warm");
  await host.finishes(untagged.offer);
  const watcher = await world.subscribe(untagged.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["StartRefused"],
    crewTags: [],
  });
  const other = await startBox(world, host, persona, "plan other work", "Warm");
  const foreman = await world.subscribe(other.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["StartRefused"],
    crewTags: ["crew:x"],
  });
  assert.deepEqual(await world.call("recordStartRefusal", refusalOf(other.session, other.offer.turnId)), {
    kind: "Recorded",
  });
  const refusals = (subscriptionId: string): number =>
    Number(
      world
        .tenantSql()
        .exec("SELECT start_refusals_in_a_row AS count FROM subscriptions WHERE subscription_id = ?", subscriptionId)
        .one().count,
    );
  assert.equal(refusals(watcher.subscriptionId), 0);
  assert.equal(refusals(foreman.subscriptionId), 1);
  assert.equal(counts(world, watcher.subscriptionId).deliveries(), 0);
});
