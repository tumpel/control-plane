import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { TranscriptAppendedSchema, TranscriptFollowSetSchema, TurnStartedEventSchema } from "@tumpel/schemas";
import { z } from "zod";
import { openSocket } from "./harness/server.ts";
import { World } from "./harness/world.ts";

const FollowedAttachmentSchema = z.object({ follows: TranscriptFollowSetSchema });

test("a transcript follow is installed before acknowledgement and survives hibernation and an append", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({ prompt: "write an answer", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  const url = `${world.origin.replace(/^http/, "ws")}/v1/events?transcripts=true&event=TurnStarted`;
  const socket = openSocket(url, { headers: { authorization: `Bearer ${world.owner.token}` } });
  const received: unknown[] = [];
  socket.on("message", (data) => received.push(JSON.parse(String(data))));
  await once(socket, "open");
  await world.settle();
  received.length = 0;
  const [server] = world.tenantSockets();
  assert.ok(server);
  const send = server.send.bind(server);
  const attachments: unknown[] = [];
  t.mock.method(server, "send", (data: string | ArrayBuffer) => {
    attachments.push(server.deserializeAttachment());
    send(data);
  });

  const bothForms = [
    { sessionId, compact: false },
    { sessionId, compact: true },
  ];
  const compact = [{ sessionId, compact: true }];
  socket.send(JSON.stringify({ type: "TranscriptFollow", sessions: bothForms }));
  socket.send(JSON.stringify({ type: "TranscriptFollow", sessions: compact }));
  await world.settle();
  assert.deepEqual(received, [
    { event: "TranscriptFollowing", sessions: bothForms },
    { event: "TranscriptFollowing", sessions: compact },
  ]);
  assert.deepEqual(
    attachments.map((value) => FollowedAttachmentSchema.parse(value).follows),
    [bothForms, compact],
  );

  const tenant = world.tenantRpc();
  world.hibernateTenant();
  assert.notEqual(world.tenantRpc(), tenant);
  assert.deepEqual(FollowedAttachmentSchema.parse(server.deserializeAttachment()).follows, compact);
  await host.writes(offer.turnId, 1, ['{"type":"assistant"}']);
  const page = await world.transcript(sessionId, { turnId: offer.turnId });
  assert.deepEqual(page.lines, [{ lineSeq: 1, turnId: offer.turnId }]);
  assert.deepEqual(FollowedAttachmentSchema.parse(server.deserializeAttachment()).follows, compact);
  assert.deepEqual(TranscriptAppendedSchema.parse(received[2]), {
    event: "TranscriptAppended",
    sessionId,
    turnId: offer.turnId,
    after: 0,
    page: { form: "Compact", sessionId, sessionState: "Running", turns: [], cursor: 1, finished: false },
  });

  await host.writes(offer.turnId, 2, ["a line that is not JSON"]);
  assert.deepEqual(received[3], { event: "TranscriptStored", sessionId, turnId: offer.turnId, cursor: 2 });

  await world.startSession({ prompt: "write another answer", tags: [] });
  const other = host.takeOffer();
  await host.claims(other);
  assert.equal(TurnStartedEventSchema.parse(received[4]).turnId, other.turnId);
  assert.deepEqual(FollowedAttachmentSchema.parse(server.deserializeAttachment()).follows, compact);

  const closed = once(socket, "close");
  socket.send(JSON.stringify({ type: "TranscriptFollow", sessions: [{ sessionId, compact: "true" }] }));
  const [code] = await closed;
  assert.equal(code, 1003);
  assert.equal(received.length, 5);
});
