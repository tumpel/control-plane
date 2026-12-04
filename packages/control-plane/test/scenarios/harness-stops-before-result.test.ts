import assert from "node:assert/strict";
import { test } from "node:test";
import { RawTranscriptPageSchema } from "@tumpel/schemas";
import { UNMETERED, World } from "./harness/world.ts";

test("a harness stream that stops before its result line fails the turn HarnessExitedWithoutResult and keeps every line it sent", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1");
  const session = await world.startSession({ prompt: "open the pin PR", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  const sent = [
    '{"type":"system","subtype":"init","session_id":"s"}',
    '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash"}]}}',
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "x".repeat(40_000) }] } }),
    '{"type":"rate_limit_event"}',
  ];
  await host.writes(offer.turnId, 1, sent);
  await world.tick(5_000);
  await host.says({
    type: "TurnComplete",
    turnId: offer.turnId,
    lastLineSeq: sent.length,
    completedAt: new Date(Date.now()).toISOString(),
  });
  await world.settle();

  const turn = await world.turn(offer.turnId);
  assert.equal(turn.state, "Failed");
  assert.equal(turn.state === "Failed" && turn.reason, "HarnessExitedWithoutResult");
  assert.equal(turn.lineCount, sent.length);
  const read = await world.fetch(
    world.owner,
    "GET",
    `/v1/sessions/${session.sessionId}/transcript?turnId=${offer.turnId}&maxBytes=1000000`,
  );
  const page = RawTranscriptPageSchema.parse(await read.json());
  assert.deepEqual(
    page.lines.map((line) => line.text),
    sent,
  );
  assert.equal(page.finished, true);
});
