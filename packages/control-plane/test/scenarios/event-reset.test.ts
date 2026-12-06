import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import {
  EventCursorExpiredProblemSchema,
  EventPageSchema,
  TurnCompletedEventSchema,
  TurnStartedEventSchema,
} from "@tumpel/schemas";
import { openSocket } from "./harness/server.ts";
import { World } from "./harness/world.ts";

test("an opted-in follower with an expired cursor opens with one EventsReset at the log tail", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  await world.startSession({ prompt: "write an answer", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  const start = await world.fetch(world.owner, "GET", "/v1/events");
  assert.equal(start.status, 200);
  const started = EventPageSchema.parse(await start.json());
  await host.finishes(offer);
  world.tenantSql().exec("DELETE FROM events WHERE event_id <= ?", started.lastEventId);
  const tail = await world.fetch(world.owner, "GET", "/v1/events");
  assert.equal(tail.status, 200);
  const { lastEventId } = EventPageSchema.parse(await tail.json());
  assert.ok(lastEventId > started.lastEventId && started.lastEventId > 0);

  const url = `${world.origin.replace(/^http/, "ws")}/v1/events?transcripts=true&afterEventId=0`;
  const socket = openSocket(url, { headers: { authorization: `Bearer ${world.owner.token}` } });
  const received: unknown[] = [];
  socket.on("message", (data) => received.push(JSON.parse(String(data))));
  await once(socket, "open");
  await world.settle();
  assert.deepEqual(received, [{ event: "EventsReset", lastEventId }]);
});

test("a legacy follower gets 410 for an expired cursor and keeps its filters on a valid cursor", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const watched = await world.startSession({ prompt: "write an answer", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await world.startSession({ prompt: "write another answer", tags: [] });
  const second = host.takeOffer();
  await host.claims(second);
  const start = await world.fetch(world.owner, "GET", "/v1/events");
  assert.equal(start.status, 200);
  const { lastEventId } = EventPageSchema.parse(await start.json());
  await host.finishes(first);
  await host.finishes(second);
  world.tenantSql().exec("DELETE FROM events WHERE event_id <= ?", lastEventId);

  const path = `/v1/events?event=TurnCompleted&sessionId=${watched.sessionId}`;
  const headers = { authorization: `Bearer ${world.owner.token}` };
  const expired = await world.request(`${path}&afterEventId=0`, { headers: { ...headers, upgrade: "websocket" } });
  assert.equal(expired.status, 410);
  assert.equal(EventCursorExpiredProblemSchema.parse(await expired.json()).oldestEventId, lastEventId + 1);

  const socket = openSocket(`${world.origin.replace(/^http/, "ws")}${path}&afterEventId=${lastEventId}`, { headers });
  const received: unknown[] = [];
  socket.on("message", (data) => received.push(JSON.parse(String(data))));
  await once(socket, "open");
  await world.settle();
  assert.equal(received.length, 1);
  const completed = TurnCompletedEventSchema.parse(received[0]);
  assert.equal(completed.sessionId, watched.sessionId);
  assert.equal(completed.turnId, first.turnId);
});

test("a throwing event send closes that follower while a healthy follower receives the same event", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  await world.startSession({ prompt: "write an answer", tags: [] });
  const offer = host.takeOffer();
  const url = `${world.origin.replace(/^http/, "ws")}/v1/events?event=TurnStarted`;
  const headers = { authorization: `Bearer ${world.owner.token}` };
  const failing = openSocket(url, { headers });
  await once(failing, "open");
  const [server] = world.eventChannelSockets();
  assert.ok(server);
  const healthy = openSocket(url, { headers });
  const received: unknown[] = [];
  healthy.on("message", (data) => received.push(JSON.parse(String(data))));
  await once(healthy, "open");
  const closeCodes: number[] = [];
  failing.on("close", (code) => closeCodes.push(code));
  const send = t.mock.method(server, "send", () => {
    throw new Error("the follower stopped accepting events");
  });

  await host.claims(offer);
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(closeCodes, [1011]);
  assert.equal(received.length, 1);
  assert.equal(TurnStartedEventSchema.parse(received[0]).turnId, offer.turnId);
});
