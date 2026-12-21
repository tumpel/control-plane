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
  host.report({ memoryAvailableMib: UNDER_FLOOR });
  await world.settle();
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

test("a subscription created after its Foreman's refusal waits for a new refusal", async (t) => {
  const { world, host, foreman, subscribe, refuse, clear } = await fixture(t);
  await refuse();
  await subscribe(["StartRefused", "CapacityAvailable"]);
  await clear();
  await host.finishes(foreman.offer);
  assert.deepEqual(world.tenantSql().exec("SELECT subscription_id FROM subscription_room_waits").toArray(), []);
  assert.equal(host.holds("TurnOffer"), false);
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
