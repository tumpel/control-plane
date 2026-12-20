import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { EventPageSchema, EventsReadySchema } from "@tumpel/schemas";
import { appendEvent } from "../../src/tenant-events.ts";
import { openSocket } from "./harness/server.ts";
import { TENANT_ID, World } from "./harness/world.ts";

test("a follower that disconnects before its first event resumes from EventsReady", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  await world.startSession({ prompt: "write an answer", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  const tail = await world.fetch(world.owner, "GET", "/v1/events");
  assert.equal(tail.status, 200);
  const { lastEventId } = EventPageSchema.parse(await tail.json());
  assert.ok(lastEventId > 0);

  const url = `${world.origin.replace(/^http/, "ws")}/v1/events?transcripts=true&event=TurnCompleted`;
  const headers = { authorization: `Bearer ${world.owner.token}` };
  const first = openSocket(url, { headers });
  const frames: unknown[] = [];
  first.on("message", (data) => frames.push(JSON.parse(String(data))));
  await once(first, "open");
  await world.settle();
  assert.deepEqual(frames, [{ event: "EventsReady", lastEventId }]);
  const ready = EventsReadySchema.parse(frames[0]);
  const closed = once(first, "close");
  first.close();
  await closed;

  await host.finishes(offer);
  const missed = await world.fetch(world.owner, "GET", `/v1/events?afterEventId=${lastEventId}&event=TurnCompleted`);
  assert.equal(missed.status, 200);
  const replay = EventPageSchema.parse(await missed.json());
  assert.equal(replay.events.length, 1);
  assert.equal(replay.events[0]?.event, "TurnCompleted");

  const resumed = openSocket(`${url}&afterEventId=${ready.lastEventId}`, { headers });
  const received: unknown[] = [];
  resumed.on("message", (data) => received.push(JSON.parse(String(data))));
  await once(resumed, "open");
  await world.settle();
  assert.deepEqual(received, [...replay.events, { event: "EventsReady", lastEventId: replay.lastEventId }]);
});

test("an opted-in follower receives more than one page of replay in order before EventsReady", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({ prompt: "write an answer", tags: [] });
  const storage = world.tenantStorage(TENANT_ID) as unknown as Parameters<typeof appendEvent>[0];
  const createdAt = Date.now();
  const events = Array.from({ length: 105 }, (_, index) => {
    const payload = { event: "TurnStarted" as const, sessionId, turnId: `turn-${index + 1}` };
    const eventId = appendEvent(storage, payload, createdAt);
    return { ...payload, eventId, tenantId: world.owner.tenantId, createdAt };
  });
  const first = events[0];
  const last = events.at(-1);
  assert.ok(first && last);

  const url = `${world.origin.replace(/^http/, "ws")}/v1/events?transcripts=true&afterEventId=${first.eventId - 1}`;
  const socket = openSocket(url, { headers: { authorization: `Bearer ${world.owner.token}` } });
  const received: unknown[] = [];
  socket.on("message", (data) => received.push(JSON.parse(String(data))));
  await once(socket, "open");
  await world.settle();
  assert.deepEqual(received, [...events, { event: "EventsReady", lastEventId: last.eventId }]);
});
