import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { EventPageSchema, EventsReadySchema, TenantApiProtocol, TurnStartedEventSchema } from "@tumpel/schemas";
import type { TenantRefusal, TenantRequest } from "../../src/tenant-api.ts";
import { openSocket } from "./harness/server.ts";
import { World } from "./harness/world.ts";

test("a legacy follower reconnects to a restarted tenant with its cursor and filters", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({ prompt: "write the first answer", tags: [] });
  const first = host.takeOffer();
  const url = `${world.origin.replace(/^http/, "ws")}/v1/events?event=TurnStarted&sessionId=${sessionId}`;
  const headers = { authorization: `Bearer ${world.owner.token}` };
  const follower = openSocket(url, { headers });
  const received: unknown[] = [];
  follower.on("message", (data) => received.push(JSON.parse(String(data))));
  await once(follower, "open");
  assert.equal(world.tenantSockets().length, 1);
  assert.equal(world.eventChannelSockets().length, 0);
  await host.claims(first);
  assert.equal(received.length, 1);
  const started = TurnStartedEventSchema.parse(received[0]);
  assert.equal(started.turnId, first.turnId);

  const closed = once(follower, "close");
  await world.restartTenant();
  await closed;
  await host.finishes(first);
  await world.passes(1_000);
  await world.sendTurn(sessionId, "write the second answer");
  const second = host.takeOffer();
  await host.claims(second);
  await world.startSession({ prompt: "answer in a different session", tags: [] });
  await host.claims(host.takeOffer());
  await host.finishes(second);
  await world.passes(1_000);
  await world.sendTurn(sessionId, "write the third answer");
  const third = host.takeOffer();
  await host.claims(third);

  const resumed = openSocket(`${url}&afterEventId=${started.eventId}`, { headers });
  const replay: unknown[] = [];
  resumed.on("message", (data) => replay.push(JSON.parse(String(data))));
  await once(resumed, "open");
  await world.settle();
  const events = TurnStartedEventSchema.array().parse(replay);
  assert.deepEqual(
    events.map((event) => [event.sessionId, event.turnId]),
    [
      [sessionId, second.turnId],
      [sessionId, third.turnId],
    ],
  );
  assert.ok((events[0]?.eventId ?? 0) > started.eventId && (events[1]?.eventId ?? 0) > (events[0]?.eventId ?? 0));
});

for (const withCursor of [false, true]) {
  test(`an older tenant hands off an upgrade ${withCursor ? "with" : "without"} a cursor and accepts the next after restart`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const host = await world.hostOnline("host-1");
    await world.startSession({ prompt: "write an answer", tags: [] });
    const offer = host.takeOffer();
    const tail = await world.fetch(world.owner, "GET", "/v1/events");
    assert.equal(tail.status, 200);
    const { lastEventId } = EventPageSchema.parse(await tail.json());
    const stale = world.tenantRpc();
    const refused: string[] = [];
    const refuse = async (request: TenantRequest): Promise<TenantRefusal> => {
      refused.push(request.operation);
      if (refused.length === 1) void world.restartTenant();
      return {
        refusal: "TenantApiVersionUnsupported",
        oldestTenantApiVersion: TenantApiProtocol.Oldest,
        tenantApiVersion: TenantApiProtocol.Version - 1,
      };
    };
    t.mock.method(stale, "handleForTenant", refuse);
    t.mock.method(stale, "handle", refuse);

    const cursor = withCursor ? `&afterEventId=${lastEventId}` : "";
    const url = `${world.origin.replace(/^http/, "ws")}/v1/events?transcripts=true&event=TurnStarted${cursor}`;
    const headers = { authorization: `Bearer ${world.owner.token}` };
    const fallback = openSocket(url, { headers });
    const legacy: unknown[] = [];
    fallback.on("message", (data) => legacy.push(JSON.parse(String(data))));
    await once(fallback, "open");
    await world.settle();
    assert.equal(world.eventChannelSockets().length, 1);
    assert.equal(world.tenantSockets().length, 0);

    const direct = openSocket(url, { headers });
    const current: unknown[] = [];
    direct.on("message", (data) => current.push(JSON.parse(String(data))));
    await once(direct, "open");
    await world.settle();
    assert.equal(world.eventChannelSockets().length, 1);
    assert.equal(world.tenantSockets().length, 1);
    const ready = EventsReadySchema.parse(current[0]);
    assert.deepEqual(legacy, [ready]);
    assert.deepEqual(current, [ready]);

    await host.claims(offer);
    const event = TurnStartedEventSchema.parse(current[1]);
    assert.equal(event.turnId, offer.turnId);
    assert.deepEqual(current, [ready, event]);
    assert.deepEqual(legacy, [ready, event]);
    assert.deepEqual(refused, ["followEvents"]);
  });
}
