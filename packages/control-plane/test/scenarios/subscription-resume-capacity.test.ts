import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { ProblemSchema, SubscriptionSchema, TenantEventSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

const day = 24 * 60 * 60 * 1000;
const UNDER_FLOOR = 4095;

const fixture = async (t: TestContext) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await startBox(world, host, personaId, "plan the work", "Warm");
  const cold = await startBox(world, host, personaId, "wait for room", "Auto", ["crew:x"]);
  await host.finishes(cold.offer);
  await host.dropsIdleBox(cold.offer);
  await world.tick(1);
  const subscribe = async (events: string[]) => {
    const created = await world.fetch(
      world.owner,
      "POST",
      "/v1/subscriptions",
      JSON.stringify({
        sessionId: foreman.session.sessionId,
        prompt: "Continue the work",
        goal: "Land the work",
        events,
        crewTags: ["crew:x"],
        expiresAt: new Date(Date.now() + 8 * day).toISOString(),
      }),
    );
    assert.equal(created.status, 200, await created.clone().text());
    const subscription = SubscriptionSchema.parse(await created.json());
    return `/v1/subscriptions/${subscription.subscriptionId}`;
  };
  const pause = async (path: string): Promise<void> => {
    const paused = await world.fetch(world.owner, "POST", `${path}/pause`, JSON.stringify({ message: "Hold" }));
    assert.equal(paused.status, 200);
    assert.equal(SubscriptionSchema.parse(await paused.json()).state, "Paused");
  };
  const resume = (path: string): Promise<Response> => world.fetch(world.owner, "POST", `${path}/resume`);
  const sql = world.tenantSql();
  const latest = (event: string): number =>
    Number(
      sql
        .exec(
          "SELECT event_id FROM events WHERE json_extract(payload, '$.event') = ? ORDER BY event_id DESC LIMIT 1",
          event,
        )
        .one().event_id,
    );
  const victim = await startBox(world, host, personaId, "make room under pressure", "Auto");
  await host.finishes(victim.offer);
  host.report({ memoryAvailableMib: UNDER_FLOOR });
  await world.settle();
  assert.deepEqual(
    host.take("BoxSuspend"),
    { type: "BoxSuspend", sessionId: victim.session.sessionId, boxId: victim.offer.boxId },
    "memory pressure suspends the Idle box before the Running Foreman",
  );
  const refuse = async (sessionId = cold.session.sessionId): Promise<number> => {
    const refused = await world.fetch(
      world.owner,
      "POST",
      `/v1/sessions/${sessionId}/turns`,
      JSON.stringify({ prompt: "build more work" }),
    );
    assert.equal(refused.status, 409, await refused.clone().text());
    return latest("StartRefused");
  };
  const clear = async (): Promise<void> => {
    host.report({ memoryAvailableMib: DEFAULT_USAGE.memoryAvailableMib });
    await world.settle();
  };
  const delivery = () => {
    const offer = host.takeOffer();
    assert.equal(offer.sessionId, foreman.session.sessionId);
    const events = TenantEventSchema.array().parse(
      offer.prompt
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line)),
    );
    return { offer, events };
  };
  return { world, host, personaId, foreman, subscribe, pause, resume, latest, refuse, clear, delivery };
};

test("a paused Foreman gets one capacity delivery on resume and none on a second resume or claim", async (t) => {
  const { world, host, foreman, subscribe, pause, resume, latest, refuse, clear, delivery } = await fixture(t);
  const path = await subscribe(["CapacityAvailable"]);
  await pause(path);
  await refuse();
  const sql = world.tenantSql();
  const waits = () => sql.exec("SELECT subscription_id FROM subscription_room_waits").toArray();
  const signals = () => sql.exec("SELECT signal_event_id FROM subscription_room_signals").toArray();
  assert.equal(waits().length, 1);
  assert.deepEqual(signals(), []);
  await clear();
  assert.equal(signals()[0]?.signal_event_id, latest("CapacityAvailable"));
  await host.finishes(foreman.offer);
  assert.equal(host.holds("TurnOffer"), false);

  const before = world.tenantRowsWritten();
  const resumed = await resume(path);
  assert.equal(resumed.status, 200);
  assert.equal(SubscriptionSchema.parse(await resumed.json()).state, "Active");
  assert.equal(world.tenantRowsWritten() - before, 28);
  const { offer, events } = delivery();
  assert.deepEqual(
    events.map(({ event, eventId }) => [event, eventId]),
    [["CapacityAvailable", latest("CapacityAvailable")]],
  );
  await host.claims(offer);
  const resumeAgain = world.tenantRowsWritten();
  assert.equal((await resume(path)).status, 200);
  assert.equal(world.tenantRowsWritten() - resumeAgain, 0);
  const replay = world.tenantRowsWritten();
  await host.claims(offer);
  assert.equal(world.tenantRowsWritten() - replay, 0);
  await host.finishes(offer);
  assert.deepEqual(waits(), []);
  assert.deepEqual(signals(), []);
  assert.equal(host.holds("TurnOffer"), false);
});

test("resume presents the latest refusal of its code and the capacity signal by exact ID", async (t) => {
  const { world, host, foreman, subscribe, pause, resume, latest, refuse, clear, delivery } = await fixture(t);
  const path = await subscribe(["StartRefused", "CapacityAvailable"]);
  const waits = () => world.tenantSql().exec("SELECT COUNT(*) AS count FROM subscription_room_waits").one().count;
  const first = await refuse();
  assert.equal(waits(), 1);
  await pause(path);
  assert.equal(waits(), 1);
  const second = await refuse();
  assert.ok(second > first);
  assert.equal(waits(), 1);
  await clear();
  await host.finishes(foreman.offer);
  assert.equal(host.holds("TurnOffer"), false);
  assert.equal((await resume(path)).status, 200);
  const { events } = delivery();
  assert.deepEqual(
    events.map(({ event, eventId }) => [event, eventId]),
    [
      ["StartRefused", second],
      ["CapacityAvailable", latest("CapacityAvailable")],
    ],
  );
  assert.equal(host.holds("TurnOffer"), false);
});

test("a subscription created after its Foreman's refusal waits for a new refusal", async (t) => {
  const { world, host, foreman, subscribe, refuse, clear } = await fixture(t);
  await refuse();
  await subscribe(["StartRefused", "CapacityAvailable"]);
  await clear();
  await host.finishes(foreman.offer);
  assert.deepEqual(world.tenantSql().exec("SELECT subscription_id FROM subscription_room_waits").toArray(), []);
  assert.equal(host.holds("TurnOffer"), false);
});

test("an active wait survives the event retention window", async (t) => {
  const { world, host, foreman, subscribe, latest, refuse, clear, delivery } = await fixture(t);
  await subscribe(["CapacityAvailable"]);
  const refusalId = await refuse();
  await host.finishes(foreman.offer);
  host.quiet();
  await world.tick(7 * day + 1);
  await host.beats();
  await clear();
  assert.deepEqual(world.tenantSql().exec("SELECT event_id FROM events WHERE event_id = ?", refusalId).toArray(), []);
  const { events } = delivery();
  assert.deepEqual(
    events.map(({ event, eventId }) => [event, eventId]),
    [["CapacityAvailable", latest("CapacityAvailable")]],
  );
});

test("resuming with a cursor past retention returns SubscriptionCursorExpired and writes nothing", async (t) => {
  const { world, host, personaId, foreman, subscribe, pause, resume, refuse, clear } = await fixture(t);
  const path = await subscribe(["CapacityAvailable"]);
  await pause(path);
  await host.finishes(foreman.offer);
  host.quiet();
  await world.tick(7 * day + 1);
  await host.beats();
  await clear();
  const cold = await startBox(world, host, personaId, "wait for room again", "Auto", ["crew:x"]);
  await host.finishes(cold.offer);
  await host.dropsIdleBox(cold.offer);
  host.report({ memoryAvailableMib: UNDER_FLOOR });
  await world.settle();
  await refuse(cold.session.sessionId);

  const before = world.tenantRowsWritten();
  const expired = await resume(path);
  assert.equal(expired.status, 410);
  assert.equal(ProblemSchema.parse(await expired.json()).code, "SubscriptionCursorExpired");
  assert.equal(world.tenantRowsWritten() - before, 0);
  assert.equal(host.holds("TurnOffer"), false);
});
