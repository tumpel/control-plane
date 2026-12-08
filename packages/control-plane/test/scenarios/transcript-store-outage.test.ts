import assert from "node:assert/strict";
import { test } from "node:test";
import { CloseCode } from "@tumpel/schemas";
import { transcriptPrefix } from "../../src/transcript.ts";
import { World } from "./harness/world.ts";

test("TurnLines whose transcript list fails close the channel with StoreFailed, and the host's resend completes the turn", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "write two lines", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  world.store.failure = { operation: "list", prefix: transcriptPrefix(world.owner.tenantId, session.sessionId) };

  const seq = host.send({
    type: "TurnLines",
    turnId: offer.turnId,
    firstLineSeq: 1,
    lines: ['{"type":"assistant","n":1}'],
  });
  await world.settle();
  const closed = await host.closed();
  assert.equal(closed.code, CloseCode.StoreFailed);
  assert.match(closed.reason, /list: We encountered an internal error\. Please try again\. \(10001\)/);
  assert.deepEqual(host.refusedSeqs(), []);
  assert.deepEqual(host.unackedSeqs(), [seq]);

  world.store.failure = null;
  const back = await world.reconnect(host);
  await world.until(
    "the resent lines acked",
    () => back.unackedSeqs(),
    (seqs) => seqs.length === 0,
  );
  await back.says({
    type: "TurnLines",
    turnId: offer.turnId,
    firstLineSeq: 2,
    lines: ['{"type":"result","subtype":"success","is_error":false}'],
  });
  await back.says({
    type: "TurnComplete",
    turnId: offer.turnId,
    lastLineSeq: 2,
    completedAt: new Date().toISOString(),
  });
  await back.answersSnapshot(session.sessionId);

  assert.equal((await world.turn(offer.turnId)).state, "Completed");
  assert.deepEqual(
    (await world.transcript(session.sessionId, {})).lines.map((line) => line.lineSeq),
    [1, 2],
  );
});
