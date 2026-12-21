import assert from "node:assert/strict";
import { test } from "node:test";
import { EventPageSchema, TenantEventSchema, TurnFailureSchema } from "@tumpel/schemas";
import { UNMETERED, World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";
import { foremanIdle, statusTrigger, tool } from "./trigger-fixtures.ts";

const HOUR = 60 * 60_000;

test("a subscribed foreman that ends its turn with nothing to wake it gets its SessionIdle event at once", async (t) => {
  const { world, host, foreman } = await foremanIdle(t);
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["SessionIdle"],
    crewTags: ["crew:x"],
  });
  await host.finishes(foreman.offer);
  await world.settle();
  const offer = host.takeOffer();
  assert.equal(offer.sessionId, foreman.session.sessionId);
  const events = offer.prompt
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => TenantEventSchema.parse(JSON.parse(line)));
  assert.deepEqual(
    events.map((event) => event.event),
    ["SessionIdle"],
  );
  const [idle] = events;
  assert.ok(idle !== undefined && idle.event === "SessionIdle");
  assert.equal(idle.sessionId, foreman.session.sessionId);
  assert.equal(idle.turnId, foreman.offer.turnId);
});

test("no event when a crew turn is in flight", async (t) => {
  const { world, host, personaId, foreman } = await foremanIdle(t);
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["SessionIdle"],
    crewTags: ["crew:x"],
  });
  await startBox(world, host, personaId, "build the change", "Warm", ["crew:x"]);
  await host.finishes(foreman.offer);
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
});

test("no event when an armed trigger targets the session", async (t) => {
  const { world, host, personaId, foreman, token } = await foremanIdle(t);
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["SessionIdle"],
    crewTags: ["crew:x"],
  });
  const created = await tool(
    world,
    token,
    "tumpel_trigger_create",
    statusTrigger("wake-pr", personaId, foreman.session.sessionId),
  );
  assert.ok(created.ok, created.text);
  await host.finishes(foreman.offer);
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
});

test("the idle wake stops when its own turn ends idle", async (t) => {
  const { world, host, foreman } = await foremanIdle(t);
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["SessionIdle"],
    crewTags: ["crew:x"],
  });
  await host.finishes(foreman.offer);
  await world.settle();
  const wake = host.takeOffer();
  assert.equal(wake.sessionId, foreman.session.sessionId);
  assert.match(wake.prompt, /"event":"SessionIdle"/);
  await host.claims(wake);
  await host.finishes(wake);
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
  assert.equal((await world.session(foreman.session.sessionId)).state, "Idle");
});

test("an idle wake is redelivered when the harness stops at a tool call", async (t) => {
  const { world, host, foreman } = await foremanIdle(t);
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["SessionIdle"],
    crewTags: ["crew:x"],
  });
  await host.finishes(foreman.offer);
  const wake = host.takeOffer();
  await host.claims(wake);
  const before = world.tenantRowsWritten();
  await host.writes(wake.turnId, 2, [
    '{"type":"result","subtype":"success","is_error":false,"duration_ms":251016,"num_turns":28,"result":"","stop_reason":"tool_use","total_cost_usd":0.895}',
  ]);
  assert.equal(world.tenantRowsWritten() - before, 1);
  await world.restartTenant();
  await host.says({ type: "TurnComplete", turnId: wake.turnId, lastLineSeq: 2, completedAt: new Date().toISOString() });

  const failed = await world.turn(wake.turnId);
  assert.equal(failed.state, "Failed");
  assert.equal(failed.reason, "HarnessExitedWithoutResult");
  assert.match(failed.detail, /stopped with a tool call open/);
  const retry = host.takeOffer();
  assert.notEqual(retry.turnId, wake.turnId);
  assert.equal(retry.sessionId, wake.sessionId);
  assert.match(retry.prompt, /"event":"SessionIdle"/);
  assert.ok(retry.prompt.includes(foreman.offer.turnId));

  const listed = await world.fetch(
    world.owner,
    "GET",
    "/v1/events?afterEventId=0&event=TurnFailed&event=TurnCompleted",
  );
  const { events } = EventPageSchema.parse(await listed.json());
  const settled = events.filter((event) => "turnId" in event && event.turnId === wake.turnId);
  const [failure] = settled;
  assert.equal(settled.length, 1);
  assert.ok(failure?.event === "TurnFailed");
  assert.equal(failure.detail, failed.detail);
});

test("an idle-wake retry folded into another turn does not wake the foreman again", async (t) => {
  const { world, host, foreman } = await foremanIdle(t);
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["SessionIdle"],
    crewTags: ["crew:x"],
  });
  await host.finishes(foreman.offer);
  await world.settle();
  const wake = host.takeOffer();
  assert.equal(wake.sessionId, foreman.session.sessionId);
  assert.match(wake.prompt, /"event":"SessionIdle"/);
  const follow = await world.sendTurn(foreman.session.sessionId, "also review the plan");
  await host.says({
    type: "TurnFailed",
    turnId: wake.turnId,
    reason: "HarnessReportedError",
    detail: "the harness exited without a result",
    failedAt: new Date().toISOString(),
  });
  const head = host.takeOffer();
  assert.equal(head.sessionId, foreman.session.sessionId);
  assert.equal(head.turnId, follow.turnId);
  const [retry] = world.tenantSql().exec<{ turn_id: string }>("SELECT turn_id FROM subscription_turns").toArray();
  assert.ok(retry !== undefined);
  const markers = world
    .tenantSql()
    .exec<{ turn_id: string }>("SELECT turn_id FROM subscription_idle_wake_turns")
    .toArray()
    .map((row) => row.turn_id);
  assert.ok(markers.includes(retry.turn_id), `the retry ${retry.turn_id} carries the idle-wake marker`);
  const folded = await world.turn(retry.turn_id);
  assert.equal(folded.state, "Failed");
  assert.equal(folded.reason, "Cancelled");

  await host.claims(head);
  await host.finishes(head);
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
  assert.equal((await world.session(foreman.session.sessionId)).state, "Idle");
});

test("a crew session with its own active subscription does not suppress the wake", async (t) => {
  const { world, host, personaId, foreman } = await foremanIdle(t);
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["SessionIdle"],
    crewTags: ["crew:x"],
  });
  const crew = await startBox(world, host, personaId, "build the change", "Warm", ["crew:x"]);
  await world.subscribe(crew.session, {
    prompt: "Crew plan",
    goal: "Crew goal",
    events: ["TurnCompleted"],
    crewTags: [],
  });
  await host.finishes(foreman.offer);
  await world.settle();
  const offer = host.takeOffer();
  assert.equal(offer.sessionId, foreman.session.sessionId);
  assert.match(offer.prompt, /"event":"SessionIdle"/);
});

test("a crew session's SessionIdle wakes the subscribed foreman", async (t) => {
  const { world, host, personaId, foreman } = await foremanIdle(t);
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["SessionIdle"],
    crewTags: ["crew:x"],
  });
  const crew = await startBox(world, host, personaId, "build the change", "Warm", ["crew:x"]);
  await host.finishes(foreman.offer);
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
  await host.finishes(crew.offer);
  await world.settle();
  const offer = host.takeOffer();
  assert.equal(offer.sessionId, foreman.session.sessionId);
  const events = offer.prompt
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => TenantEventSchema.parse(JSON.parse(line)));
  assert.deepEqual(
    events.map((event) => event.event),
    ["SessionIdle"],
  );
  const [idle] = events;
  assert.ok(idle !== undefined && idle.event === "SessionIdle");
  assert.equal(idle.sessionId, crew.session.sessionId);
  assert.equal(idle.turnId, crew.offer.turnId);
});

test("a plan-limit failure of a subscribed foreman still resends the original prompt at the reset", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.quiet();
  await world.idlesFor((2 * HOUR) / 1000);
  const personaId = await mcpPersona(world);
  const foreman = await startBox(world, host, personaId, "plan the work", "Warm");
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["SessionIdle"],
    crewTags: ["crew:x"],
  });
  const reset = Date.now() + HOUR;
  await host.says({
    type: "TurnFailed",
    turnId: foreman.offer.turnId,
    reason: "PlanLimitReached",
    detail: "The five-hour plan limit was reached",
    failedAt: new Date().toISOString(),
    resetsAt: new Date(reset).toISOString(),
  });
  await host.answersSnapshot(foreman.session.sessionId);
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
  const failure = await world.fetch(world.owner, "GET", `/v1/turns/${foreman.offer.turnId}/failure`);
  assert.equal(failure.status, 200);
  assert.equal(TurnFailureSchema.parse(await failure.json()).resendAt, new Date(reset).toISOString());

  await world.tick(reset - Date.now() - 1);
  await host.beats();
  assert.equal(await world.alarmStep(), false);
  await world.tick(1);
  assert.ok(await world.alarmStep());
  const resent = await host.next("TurnOffer");
  assert.equal(resent.sessionId, foreman.session.sessionId);
  assert.equal(resent.prompt, "plan the work");
});

test("a plan-limit failure with a follow-up already queued runs the queued prompt and schedules no resend", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.quiet();
  const personaId = await mcpPersona(world);
  const foreman = await startBox(world, host, personaId, "plan the work", "Warm");
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["SessionIdle"],
    crewTags: ["crew:x"],
  });
  const follow = await world.sendTurn(foreman.session.sessionId, "replan after the limit");
  const reset = Date.now() + HOUR;
  await host.says({
    type: "TurnFailed",
    turnId: foreman.offer.turnId,
    reason: "PlanLimitReached",
    detail: "The five-hour plan limit was reached",
    failedAt: new Date().toISOString(),
    resetsAt: new Date(reset).toISOString(),
  });
  await world.settle();
  const queued = host.takeOffer();
  assert.equal(queued.sessionId, foreman.session.sessionId);
  assert.equal(queued.turnId, follow.turnId);
  assert.match(queued.prompt, /replan after the limit/);
  const failure = await world.fetch(world.owner, "GET", `/v1/turns/${foreman.offer.turnId}/failure`);
  assert.equal(failure.status, 200);
  assert.equal(TurnFailureSchema.parse(await failure.json()).resendAt, undefined);

  await host.claims(queued);
  await host.finishes(queued);
  await world.settle();
  assert.equal((await world.turn(follow.turnId)).state, "Completed");
});
