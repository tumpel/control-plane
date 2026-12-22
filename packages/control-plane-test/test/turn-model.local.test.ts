import assert from "node:assert/strict";
import { after, test } from "node:test";
import { must } from "@tumpel/control-plane-seed/client";
import { startRun } from "@tumpel/control-plane-seed/run";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import { enrolTestHost } from "./test-host.ts";

const run = await startRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

test("turns that wait behind another each run on the model they were sent with", async () => {
  const { personas } = await seed(run, profile("session"));
  const host = await enrolTestHost(run, "Open");
  const channel = host.dial();
  after(() => channel.close());
  await channel.welcome;

  const started = must(
    await run.api.POST("/v1/sessions", {
      body: {
        personaId: personas.agent?.personaId ?? "",
        repository: "ct-owner/sandbox",
        model: "haiku",
        prompt: "First",
        tags: [run.prefix.slice(0, -1)],
      },
    }),
    "POST /v1/sessions",
  );
  const { sessionId } = started.session;
  run.ledger.record("Session", sessionId);
  const session = { params: { path: { sessionId } } };
  const runTurn = async () => {
    const offer = await channel.next("TurnOffer");
    await channel.send({ type: "TurnClaim", turnId: offer.turnId, boxId: offer.boxId });
    await channel.next("TurnClaimed");
    const lines = [
      JSON.stringify({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Done" }),
    ];
    await channel.send({ type: "TurnLines", turnId: offer.turnId, firstLineSeq: offer.lastLineSeq + 1, lines });
    await channel.send({
      type: "TurnComplete",
      turnId: offer.turnId,
      lastLineSeq: offer.lastLineSeq + lines.length,
      completedAt: new Date().toISOString(),
    });
    return { prompt: offer.prompt, model: offer.model, boxId: offer.boxId };
  };

  for (const body of [
    { prompt: "Second", model: "sonnet" },
    { prompt: "Third" },
    { prompt: "Fourth", model: "opus" },
  ]) {
    must(await run.api.POST("/v1/sessions/{sessionId}/turns", { ...session, body }), "POST turns");
  }
  const first = await runTurn();
  const second = await runTurn();
  const fourth = await runTurn();
  assert.deepEqual([first.model, second.model, fourth.model], ["haiku", "sonnet", "opus"]);
  assert.match(second.prompt, /Second[\s\S]*Third/);
  assert.equal(fourth.prompt, "Fourth");
  assert.equal(must(await run.api.GET("/v1/sessions/{sessionId}", session), "GET session").model, "opus");

  must(await run.api.POST("/v1/sessions/{sessionId}/archive", session), "POST archive");
  await channel.next("BoxDiscard");
  await channel.send({ type: "BoxGone", sessionId, boxId: fourth.boxId });
});
