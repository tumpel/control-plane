import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, ProblemSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { SETTINGS, World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

const UNDER_FLOOR = 4095;

test("after the floor clears, capacity fires only when a waiting box size fits, once, and that send is placed", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const listed = await world.fetch(world.owner, "GET", "/v1/personas");
  assert.equal(listed.status, 200);
  const [defaultPersona] = PersonaSchema.array().parse(await listed.json());
  assert.ok(defaultPersona);
  const { personaId } = defaultPersona;
  const sized = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${personaId}`,
    JSON.stringify({ tumpelMcp: true, boxDiskMib: 32_768 }),
  );
  assert.equal(sized.status, 200, await sized.clone().text());
  const { secretSetId } = PersonaSchema.parse(await sized.json());
  const persona = async (name: string, boxMemoryMib: number, boxDiskMib: number): Promise<string> => {
    const created = await world.fetch(
      world.owner,
      "POST",
      "/v1/personas",
      JSON.stringify({
        name,
        harness: "ClaudeCode",
        secretSetId,
        connectorIds: [],
        files: [],
        boxMemoryMib,
        boxDiskMib,
      }),
    );
    assert.equal(created.status, 200, await created.clone().text());
    return PersonaSchema.parse(await created.json()).personaId;
  };
  const wide = await persona("Wide", 4_096, 32_768);
  const deep = await persona("Deep", 2_048, 65_536);
  const stoppedOn = async (crewPersonaId: string): Promise<string> => {
    const box = await startBox(world, host, crewPersonaId, "build crew work", "Auto", ["crew:x"]);
    await host.finishes(box.offer);
    await host.dropsIdleBox(box.offer);
    return box.session.sessionId;
  };
  const wideSession = await stoppedOn(wide);
  const deepSession = await stoppedOn(deep);
  const foreman = await startBox(world, host, personaId, "plan the work", "Warm");
  await host.finishes(foreman.offer);
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["CapacityAvailable"],
    crewTags: ["crew:x"],
  });
  const crew = await startBox(world, host, wide, "build the work", "Warm");
  await host.finishes(crew.offer);
  host.report({ memoryBudgetMib: 7_864, diskBudgetMib: 82_768, memoryAvailableMib: UNDER_FLOOR });
  await world.settle();
  const send = (sessionId: string): Promise<Response> =>
    world.fetch(world.owner, "POST", `/v1/sessions/${sessionId}/turns`, JSON.stringify({ prompt: "resume crew work" }));
  for (const sessionId of [wideSession, deepSession]) {
    const refused = await send(sessionId);
    assert.equal(refused.status, 409, await refused.clone().text());
    assert.equal(ProblemSchema.parse(await refused.json()).code, "PoolExhausted");
  }
  const sql = world.tenantSql();
  const signals = (): number =>
    Number(
      sql
        .exec("SELECT COUNT(*) AS count FROM events WHERE json_extract(payload, '$.event') = 'CapacityAvailable'")
        .one().count,
    );

  host.report({ memoryAvailableMib: DEFAULT_USAGE.memoryAvailableMib });
  await world.settle();
  assert.equal(signals(), 0);
  host.report({ memoryHeldMib: 512 });
  await world.settle();
  host.report({ memoryHeldMib: 0 });
  await world.settle();
  assert.equal(signals(), 0);
  assert.equal(host.holds("TurnOffer"), false);

  await host.dropsIdleBox(crew.offer);
  assert.equal(signals(), 1);
  const capacity = host.takeOffer();
  assert.equal(capacity.sessionId, foreman.session.sessionId);
  assert.match(capacity.prompt, /"event":"CapacityAvailable"/);
  assert.equal(host.holds("TurnOffer"), false);

  const retried = await send(wideSession);
  assert.equal(retried.status, 200, await retried.clone().text());
  const offer = host.takeOffer();
  assert.equal(offer.boxMemoryMib, 4_096);
  assert.equal(signals(), 1);
});

test("a waiting Foreman's own idle Auto box does not wake it until room frees elsewhere", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const cold = await startBox(world, host, personaId, "wait for room", "Auto", ["crew:x"]);
  await host.finishes(cold.offer);
  await host.dropsIdleBox(cold.offer);
  const foreman = await startBox(world, host, personaId, "plan the work", "Auto");
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["CapacityAvailable"],
    crewTags: ["crew:x"],
  });
  const crew = await startBox(world, host, personaId, "build the work", "Warm");
  await host.finishes(crew.offer);
  host.report({ memoryBudgetMib: 4_096, memoryAvailableMib: UNDER_FLOOR });
  await world.settle();
  const refused = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${cold.session.sessionId}/turns`,
    JSON.stringify({ prompt: "build more work" }),
  );
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.equal(ProblemSchema.parse(await refused.json()).code, "PoolExhausted");
  host.report({ memoryAvailableMib: DEFAULT_USAGE.memoryAvailableMib });
  await world.settle();
  const sql = world.tenantSql();
  const signals = (): number =>
    Number(
      sql
        .exec("SELECT COUNT(*) AS count FROM events WHERE json_extract(payload, '$.event') = 'CapacityAvailable'")
        .one().count,
    );

  await host.finishes(foreman.offer);
  assert.equal((await world.session(foreman.session.sessionId)).state, "Idle");
  assert.equal(signals(), 0);
  assert.equal(host.holds("TurnOffer"), false);

  await host.dropsIdleBox(crew.offer);
  assert.equal(signals(), 1);
  const capacity = host.takeOffer();
  assert.equal(capacity.sessionId, foreman.session.sessionId);
  assert.match(capacity.prompt, /"event":"CapacityAvailable"/);
});
test("a wait armed before sizes were stored survives a failed archive and gets one release from the retry", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await startBox(world, host, personaId, "plan the work", "Warm");
  await host.finishes(foreman.offer);
  const subscription = await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["CapacityAvailable"],
    crewTags: ["crew:x"],
  });
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  const other = await world.hostOnline("host-2");
  const stopped = await startBox(world, other, personaId, "work elsewhere", "Warm");
  await other.finishes(stopped.offer);
  const stop = await world.fetch(world.owner, "POST", `/v1/sessions/${stopped.session.sessionId}/stop`);
  assert.equal(stop.status, 200, await stop.clone().text());
  await other.dropsIdleBox(stopped.offer);
  assert.equal((await world.session(stopped.session.sessionId)).state, "Stopped");
  const sourceSubscription = await world.subscribe(stopped.session, {
    prompt: "source subscription",
    goal: "the source work is done",
    events: ["TurnCompleted"],
    crewTags: [],
  });
  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${other.hostId}/revoke`);
  assert.equal(revoked.status, 200, await revoked.clone().text());
  const sql = world.tenantSql();
  sql.exec("INSERT INTO subscription_room_waits (subscription_id) VALUES (?)", subscription.subscriptionId);
  const signals = (): number =>
    Number(
      sql
        .exec("SELECT COUNT(*) AS count FROM events WHERE json_extract(payload, '$.event') = 'CapacityAvailable'")
        .one().count,
    );

  world.tenantSql().exec(`CREATE TRIGGER reject_archive_subscription_end BEFORE INSERT ON subscription_ends
    BEGIN SELECT RAISE(ABORT, 'archive subscription end refused'); END`);
  const logged = t.mock.method(console, "error");
  const failed = await world.fetch(world.owner, "POST", `/v1/sessions/${stopped.session.sessionId}/archive`);
  assert.equal(failed.status, 500, await failed.clone().text());
  assert.equal(ProblemSchema.parse(await failed.json()).code, "UnexpectedFault");
  const fault = logged.mock.calls.find((call) => call.arguments[0] === "UnexpectedFault")?.arguments[1];
  assert.match(String(fault), /archive subscription end refused/);
  assert.equal((await world.session(stopped.session.sessionId)).state, "Stopped");
  assert.equal(signals(), 0);
  assert.equal(host.holds("TurnOffer"), false);
  assert.equal((await world.subscription(sourceSubscription.subscriptionId)).state, "Active");

  world.tenantSql().exec("DROP TRIGGER reject_archive_subscription_end");
  const archived = await world.fetch(world.owner, "POST", `/v1/sessions/${stopped.session.sessionId}/archive`);
  assert.equal(archived.status, 200, await archived.clone().text());
  const ended = await world.subscription(sourceSubscription.subscriptionId);
  assert.equal(ended.state === "Ended" ? ended.reason : ended.state, "SessionArchived");
  assert.equal(signals(), 1);
  const capacity = host.takeOffer();
  assert.equal(capacity.sessionId, foreman.session.sessionId);
  assert.match(capacity.prompt, /"event":"CapacityAvailable"/);

  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib - 1_024 });
  await world.settle();
  assert.equal(signals(), 1);
});

test("a stranded send's wait is released when its host returns full with the box still held", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const away = await world.hostOnline("host-2");
  const personaId = await mcpPersona(world);
  const foreman = await startBox(world, host, personaId, "plan the work", "Warm");
  await host.finishes(foreman.offer);
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["CapacityAvailable"],
    crewTags: ["crew:x"],
  });
  const crew = await startBox(world, away, personaId, "build the work", "Warm", ["crew:x"]);
  await away.finishes(crew.offer);
  world.tenantSql().exec("DELETE FROM snapshots WHERE session_id = ?", crew.session.sessionId);
  away.quiet();
  await world.passes(SETTINGS.heartbeatDeadlineSeconds * 1000 + 1);
  const send = (): Promise<Response> =>
    world.fetch(
      world.owner,
      "POST",
      `/v1/sessions/${crew.session.sessionId}/turns`,
      JSON.stringify({ prompt: "continue work" }),
    );
  const refused = await send();
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.equal(ProblemSchema.parse(await refused.json()).code, "HostOffline");
  const signals = (): number =>
    Number(
      world
        .tenantSql()
        .exec("SELECT COUNT(*) AS count FROM events WHERE json_extract(payload, '$.event') = 'CapacityAvailable'")
        .one().count,
    );
  assert.equal(signals(), 0);

  const back = await world.reconnect(away, {
    usage: { ...DEFAULT_USAGE, memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib },
  });
  await world.settle();
  assert.equal(signals(), 1);
  const capacity = host.takeOffer();
  assert.equal(capacity.sessionId, foreman.session.sessionId);
  assert.match(capacity.prompt, /"event":"CapacityAvailable"/);

  const resent = await send();
  assert.equal(resent.status, 200, await resent.clone().text());
  const offer = back.takeOffer();
  assert.equal(offer.sessionId, crew.session.sessionId);
  assert.equal(offer.boxId, crew.offer.boxId);
});

test("room on a paused host wakes the wait for a warm box on it and leaves the wait for a new box in place", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const cold = await startBox(world, host, personaId, "wait for a new box", "Auto", ["crew:new"]);
  await host.finishes(cold.offer);
  await host.dropsIdleBox(cold.offer);
  const warm = await startBox(world, host, personaId, "keep a warm box", "Warm", ["crew:warm"]);
  await host.finishes(warm.offer);
  const subscribed = async (crew: string) => {
    const foreman = await startBox(world, host, personaId, `plan ${crew}`, "Warm");
    await host.finishes(foreman.offer);
    const subscription = await world.subscribe(foreman.session, {
      prompt: "Continue the work",
      goal: "Land the work",
      events: ["CapacityAvailable"],
      crewTags: [crew],
    });
    return { foreman, subscription };
  };
  const forNew = await subscribed("crew:new");
  const forWarm = await subscribed("crew:warm");
  host.report({ memoryAvailableMib: UNDER_FLOOR });
  await world.settle();
  for (const sessionId of [cold.session.sessionId, warm.session.sessionId]) {
    const refused = await world.fetch(
      world.owner,
      "POST",
      `/v1/sessions/${sessionId}/turns`,
      JSON.stringify({ prompt: "build more work" }),
    );
    assert.equal(refused.status, 409, await refused.clone().text());
  }
  const paused = await world.fetch(world.owner, "PATCH", `/v1/hosts/${host.hostId}`, '{"placement":"Paused"}');
  assert.equal(paused.status, 200, await paused.clone().text());
  const sql = world.tenantSql();
  const waits = () =>
    sql
      .exec<{ subscription_id: string }>("SELECT subscription_id FROM subscription_room_waits ORDER BY subscription_id")
      .toArray()
      .map((row) => row.subscription_id);
  assert.deepEqual(waits(), [forNew.subscription.subscriptionId, forWarm.subscription.subscriptionId].sort());

  host.report({ memoryAvailableMib: DEFAULT_USAGE.memoryAvailableMib });
  await world.settle();

  assert.deepEqual(waits(), [forNew.subscription.subscriptionId]);
  const capacity = host.takeOffer();
  assert.equal(capacity.sessionId, forWarm.foreman.session.sessionId);
  assert.match(capacity.prompt, /"event":"CapacityAvailable"/);
  assert.equal(host.holds("TurnOffer"), false);
});
