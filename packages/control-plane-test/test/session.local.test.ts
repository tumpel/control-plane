import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, test } from "node:test";
import { must } from "@tumpel/control-plane-seed/client";
import { startRun } from "@tumpel/control-plane-seed/run";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import { enrolTestHost } from "./test-host.ts";

const run = await startRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

const { personas } = await seed(run, profile("session"));
const host = await enrolTestHost(run, "Open");
const channel = host.dial();
after(() => channel.close());
await channel.welcome;

const storeSnapshot = async () => {
  const snapshot = await channel.next("SnapshotRequest");
  const bytes = Buffer.from("ct snapshot");
  assert.equal((await fetch(snapshot.uploadUrl, { method: "PUT", body: bytes })).status, 200);
  await channel.send({
    type: "SnapshotDone",
    snapshotId: snapshot.snapshotId,
    sizeBytes: bytes.byteLength,
    digest: createHash("sha256").update(bytes).digest("hex"),
  });
  return snapshot;
};

test("a session runs its turn on the test host, snapshots its box and ends archived", async () => {
  const started = must(
    await run.api.POST("/v1/sessions", {
      body: {
        personaId: personas.agent?.personaId ?? "",
        repository: "ct-owner/sandbox",
        model: "haiku",
        prompt: "Say hello",
        tags: [run.prefix.slice(0, -1)],
      },
    }),
    "POST /v1/sessions",
  );
  const { sessionId } = started.session;
  run.ledger.record("Session", sessionId);
  const session = { params: { path: { sessionId } } };

  const offer = await channel.next("TurnOffer");
  assert.deepEqual({ sessionId: offer.sessionId, turnId: offer.turnId }, { sessionId, turnId: started.turn.turnId });
  await channel.send({ type: "TurnClaim", turnId: offer.turnId, boxId: offer.boxId });
  await channel.next("TurnClaimed");
  const lines = [
    JSON.stringify({ type: "user", text: "Say hello" }),
    JSON.stringify({ type: "assistant", text: "Hello" }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Hello" }),
  ];
  await channel.send({ type: "TurnLines", turnId: offer.turnId, firstLineSeq: offer.lastLineSeq + 1, lines });
  await channel.send({
    type: "TurnComplete",
    turnId: offer.turnId,
    lastLineSeq: offer.lastLineSeq + lines.length,
    completedAt: new Date().toISOString(),
  });

  await storeSnapshot();

  const turn = must(
    await run.api.GET("/v1/turns/{turnId}", { params: { path: { turnId: offer.turnId } } }),
    "GET /v1/turns/{turnId}",
  );
  assert.equal(turn.state, "Completed");
  const transcript = must(
    await run.api.GET("/v1/sessions/{sessionId}/transcript", session),
    "GET /v1/sessions/{sessionId}/transcript",
  );
  if (transcript.form !== "Raw") assert.fail(`the transcript reads ${transcript.form}`);
  assert.deepEqual(
    transcript.lines.map(({ text }) => text),
    lines,
  );

  const archived = must(
    await run.api.POST("/v1/sessions/{sessionId}/archive", session),
    "POST /v1/sessions/{sessionId}/archive",
  );
  assert.equal(archived.state, "Archived");
  const discard = await channel.next("BoxDiscard");
  assert.deepEqual({ sessionId: discard.sessionId, boxId: discard.boxId }, { sessionId, boxId: offer.boxId });
  await channel.send({ type: "BoxGone", sessionId, boxId: offer.boxId });
});

test("turns that wait behind another each run on the model they were sent with", async () => {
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
  for (const body of [
    { prompt: "Second", model: "sonnet" },
    { prompt: "Third" },
    { prompt: "Fourth", model: "opus" },
  ]) {
    must(
      await run.api.POST("/v1/sessions/{sessionId}/turns", { ...session, body }),
      "POST /v1/sessions/{sessionId}/turns",
    );
  }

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
    await storeSnapshot();
    return offer;
  };
  const first = await runTurn();
  const second = await runTurn();
  const fourth = await runTurn();
  assert.deepEqual([first.model, second.model, fourth.model], ["haiku", "sonnet", "opus"]);
  assert.match(second.prompt, /Second[\s\S]*Third/);
  assert.equal(fourth.prompt, "Fourth");
  const read = must(await run.api.GET("/v1/sessions/{sessionId}", session), "GET /v1/sessions/{sessionId}");
  assert.equal(read.model, "opus");

  must(await run.api.POST("/v1/sessions/{sessionId}/archive", session), "POST /v1/sessions/{sessionId}/archive");
  await channel.next("BoxDiscard");
  await channel.send({ type: "BoxGone", sessionId, boxId: fourth.boxId });
});

test("a host short of memory frees the next idle box when the oldest one cannot store its snapshot", async () => {
  const lines = [
    JSON.stringify({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Done" }),
  ];
  const start = {
    personaId: personas.agent?.personaId ?? "",
    repository: "ct-owner/sandbox",
    model: "haiku",
    tags: [run.prefix.slice(0, -1)],
  };

  const oldest = must(
    await run.api.POST("/v1/sessions", { body: { ...start, prompt: "Oldest" } }),
    "POST /v1/sessions",
  ).session;
  run.ledger.record("Session", oldest.sessionId);
  const oldestOffer = await channel.next("TurnOffer");
  assert.equal(oldestOffer.sessionId, oldest.sessionId);
  await channel.send({ type: "TurnClaim", turnId: oldestOffer.turnId, boxId: oldestOffer.boxId });
  await channel.next("TurnClaimed");
  await channel.send({
    type: "TurnLines",
    turnId: oldestOffer.turnId,
    firstLineSeq: oldestOffer.lastLineSeq + 1,
    lines,
  });
  await channel.send({
    type: "TurnComplete",
    turnId: oldestOffer.turnId,
    lastLineSeq: oldestOffer.lastLineSeq + lines.length,
    completedAt: new Date().toISOString(),
  });
  for (const attempt of ["the turn's snapshot", "the snapshot of the failed turn"]) {
    const asked = await channel.next("SnapshotRequest");
    assert.equal(asked.sessionId, oldest.sessionId, attempt);
    await channel.send({
      type: "SnapshotFailed",
      snapshotId: asked.snapshotId,
      reason: "SnapshotUnwritable",
      detail: "the snapshot directory is missing",
      failedAt: new Date().toISOString(),
    });
  }

  const next = must(
    await run.api.POST("/v1/sessions", { body: { ...start, prompt: "Next" } }),
    "POST /v1/sessions",
  ).session;
  run.ledger.record("Session", next.sessionId);
  const nextOffer = await channel.next("TurnOffer");
  assert.equal(nextOffer.sessionId, next.sessionId);
  await channel.send({ type: "TurnClaim", turnId: nextOffer.turnId, boxId: nextOffer.boxId });
  await channel.next("TurnClaimed");
  await channel.send({ type: "TurnLines", turnId: nextOffer.turnId, firstLineSeq: nextOffer.lastLineSeq + 1, lines });
  await channel.send({
    type: "TurnComplete",
    turnId: nextOffer.turnId,
    lastLineSeq: nextOffer.lastLineSeq + lines.length,
    completedAt: new Date().toISOString(),
  });
  const stored = await storeSnapshot();
  assert.equal(stored.sessionId, next.sessionId);

  channel.beat({ sessionIds: [oldest.sessionId, next.sessionId], turnIds: [] }, 1024);
  const suspend = await channel.next("BoxSuspend");
  assert.deepEqual(
    { sessionId: suspend.sessionId, boxId: suspend.boxId },
    { sessionId: next.sessionId, boxId: nextOffer.boxId },
  );
  await channel.send({ type: "BoxSuspended", sessionId: next.sessionId, boxId: nextOffer.boxId, diskBytes: 1 });

  for (const { sessionId, boxId } of [oldestOffer, nextOffer]) {
    must(
      await run.api.POST("/v1/sessions/{sessionId}/archive", { params: { path: { sessionId } } }),
      "POST /v1/sessions/{sessionId}/archive",
    );
    const discard = await channel.next("BoxDiscard");
    assert.deepEqual({ sessionId: discard.sessionId, boxId: discard.boxId }, { sessionId, boxId });
    await channel.send({ type: "BoxGone", sessionId, boxId });
  }
});
