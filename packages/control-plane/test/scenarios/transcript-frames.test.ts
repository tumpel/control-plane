import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { TranscriptAppendedSchema } from "@tumpel/schemas";
import { chunkKey } from "../../src/transcript.ts";
import { openSocket } from "./harness/server.ts";
import { World } from "./harness/world.ts";

const follower = async (world: World, sessionId?: string) => {
  const query = sessionId === undefined ? "" : "&transcripts=true";
  const socket = openSocket(`${world.origin.replace(/^http/, "ws")}/v1/events?event=TurnCompleted${query}`, {
    headers: { authorization: `Bearer ${world.owner.token}` },
  });
  const received: unknown[] = [];
  socket.on("message", (data) => received.push(JSON.parse(String(data))));
  await once(socket, "open");
  if (sessionId !== undefined) {
    socket.send(JSON.stringify({ type: "TranscriptFollow", sessions: [{ sessionId, compact: false }] }));
  }
  await world.settle();
  received.length = 0;
  return { socket, received };
};

test("a stored batch of 200 transcript lines reaches only its healthy followers in one frame", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({ prompt: "write a long answer", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  const otherSession = await world.startSession({ prompt: "write another answer", tags: [] });
  await host.claims(host.takeOffer());

  const failing = await follower(world, sessionId);
  const [server] = world.tenantSockets();
  assert.ok(server);
  const matching = await follower(world, sessionId);
  const unrelated = await follower(world, otherSession.sessionId);
  const legacy = await follower(world);
  const closeCodes: number[] = [];
  failing.socket.on("close", (code) => closeCodes.push(code));
  const key = chunkKey(world.owner.tenantId, sessionId, offer.turnId, 1, 200);
  let storedAtSend = false;
  const send = t.mock.method(server, "send", () => {
    storedAtSend = world.store.copy().some(([stored]) => stored === key);
    throw new Error("the follower stopped accepting transcript frames");
  });

  const texts = Array.from({ length: 200 }, (_, at) =>
    JSON.stringify({ type: "assistant", n: at + 1, text: "a".repeat(200) }),
  );
  const encode = t.mock.method(TextEncoder.prototype, "encode");
  const rows = world.tenantRowsWritten();
  const [sent] = await host.writes(offer.turnId, 1, texts);
  assert.ok(sent !== undefined && host.acknowledgedSeq() >= sent);
  assert.equal(send.mock.callCount(), 1);
  assert.ok(storedAtSend);
  assert.deepEqual(closeCodes, [1011]);
  assert.deepEqual(unrelated.received, []);
  assert.deepEqual(legacy.received, []);
  assert.equal(world.tenantRowsWritten() - rows, 0);
  const encoded = encode.mock.calls.filter(
    ({ arguments: [input] }) => input?.endsWith("\n") && input.includes('"lineSeq":') && input.includes(offer.turnId),
  );
  assert.equal(encoded.length, 400, "encode each line once for storage and once for both raw followers");

  assert.equal(matching.received.length, 1);
  const frame = TranscriptAppendedSchema.parse(matching.received[0]);
  assert.equal(frame.sessionId, sessionId);
  assert.equal(frame.turnId, offer.turnId);
  assert.equal(frame.after, 0);
  assert.equal(frame.page.cursor, 200);
  assert.equal(frame.page.finished, false);
  assert.equal(frame.page.form, "Raw");
  assert.deepEqual(
    frame.page.lines.map(({ lineSeq, text }) => [lineSeq, text]),
    texts.map((text, at) => [at + 1, text]),
  );
});

test("an unwatched transcript append encodes only the stored line and makes no event channel RPC", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({ prompt: "write an answer", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  const legacy = await follower(world);
  const encode = t.mock.method(TextEncoder.prototype, "encode");
  const eventChannel = t.mock.method(world.eventChannels(), "getByName");
  const marker = "an unwatched transcript line";
  const line = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: marker }] } });
  const rows = world.tenantRowsWritten();
  await host.writes(offer.turnId, 1, [line]);

  const encoded = encode.mock.calls
    .map(({ arguments: [input] }) => input)
    .filter((input) => input === marker || (input?.endsWith("\n") && input.includes(marker)));
  assert.equal(encoded.length, 1);
  assert.match(encoded[0] ?? "", /"lineSeq":1/);
  assert.equal(eventChannel.mock.callCount(), 0);
  assert.deepEqual(legacy.received, []);
  assert.equal(world.tenantRowsWritten() - rows, 0);
  const page = await world.transcript(sessionId, { turnId: offer.turnId });
  assert.equal(page.cursor, 1);
});
