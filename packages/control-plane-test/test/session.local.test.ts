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

const LINES = [
  JSON.stringify({ type: "user", text: "Say hello" }),
  JSON.stringify({ type: "assistant", text: "Hello" }),
  JSON.stringify({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Hello" }),
];

const startSession = async (prompt: string) => {
  const started = must(
    await run.api.POST("/v1/sessions", {
      body: {
        personaId: personas.agent?.personaId ?? "",
        repository: "ct-owner/sandbox",
        model: "haiku",
        prompt,
        tags: [run.prefix.slice(0, -1)],
      },
    }),
    "POST /v1/sessions",
  );
  run.ledger.record("Session", started.session.sessionId);
  return started;
};

const runTurn = async () => {
  const offer = await channel.next("TurnOffer");
  await channel.send({ type: "TurnClaim", turnId: offer.turnId, boxId: offer.boxId });
  await channel.next("TurnClaimed");
  await channel.send({ type: "TurnLines", turnId: offer.turnId, firstLineSeq: offer.lastLineSeq + 1, lines: LINES });
  await channel.send({
    type: "TurnComplete",
    turnId: offer.turnId,
    lastLineSeq: offer.lastLineSeq + LINES.length,
    completedAt: new Date().toISOString(),
  });
  return offer;
};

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
};

const failSnapshot = async (sessionId: string) => {
  const snapshot = await channel.next("SnapshotRequest");
  assert.equal(snapshot.sessionId, sessionId);
  await channel.send({
    type: "SnapshotFailed",
    snapshotId: snapshot.snapshotId,
    reason: "SnapshotUnwritable",
    detail: "the snapshot directory is missing",
    failedAt: new Date().toISOString(),
  });
};

const archive = async ({ sessionId, boxId }: { sessionId: string; boxId: string }) => {
  const archived = must(
    await run.api.POST("/v1/sessions/{sessionId}/archive", { params: { path: { sessionId } } }),
    "POST /v1/sessions/{sessionId}/archive",
  );
  assert.equal(archived.state, "Archived");
  const discard = await channel.next("BoxDiscard");
  assert.deepEqual({ sessionId: discard.sessionId, boxId: discard.boxId }, { sessionId, boxId });
  await channel.send({ type: "BoxGone", sessionId, boxId });
};

test("a session runs its turn on the test host, snapshots its box and ends archived", async () => {
  const started = await startSession("Say hello");
  const { sessionId } = started.session;
  const offer = await runTurn();
  assert.deepEqual({ sessionId: offer.sessionId, turnId: offer.turnId }, { sessionId, turnId: started.turn.turnId });
  await storeSnapshot();

  const turn = must(
    await run.api.GET("/v1/turns/{turnId}", { params: { path: { turnId: offer.turnId } } }),
    "GET /v1/turns/{turnId}",
  );
  assert.equal(turn.state, "Completed");
  const transcript = must(
    await run.api.GET("/v1/sessions/{sessionId}/transcript", { params: { path: { sessionId } } }),
    "GET /v1/sessions/{sessionId}/transcript",
  );
  if (transcript.form !== "Raw") assert.fail(`the transcript reads ${transcript.form}`);
  assert.deepEqual(
    transcript.lines.map(({ text }) => text),
    LINES,
  );
  await archive(offer);
});

test("turns that wait behind another each run on the model they were sent with", async () => {
  const { sessionId } = (await startSession("First")).session;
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

  const first = await runTurn();
  await storeSnapshot();
  const second = await runTurn();
  await storeSnapshot();
  const fourth = await runTurn();
  await storeSnapshot();
  assert.deepEqual([first.model, second.model, fourth.model], ["haiku", "sonnet", "opus"]);
  assert.match(second.prompt, /Second[\s\S]*Third/);
  assert.equal(fourth.prompt, "Fourth");
  const read = must(await run.api.GET("/v1/sessions/{sessionId}", session), "GET /v1/sessions/{sessionId}");
  assert.equal(read.model, "opus");

  await archive(fourth);
});

test("a host short of memory frees the next idle box when the oldest one fails its snapshot", async () => {
  await startSession("Oldest");
  const oldest = await runTurn();
  await failSnapshot(oldest.sessionId);
  await startSession("Next");
  const next = await runTurn();
  await storeSnapshot();
  const held = { sessionIds: [oldest.sessionId, next.sessionId], turnIds: [] };

  channel.beat(held, 1024);
  await failSnapshot(oldest.sessionId);
  channel.beat(held, 1024);
  const suspend = await channel.next("BoxSuspend");
  assert.deepEqual(
    { sessionId: suspend.sessionId, boxId: suspend.boxId },
    { sessionId: next.sessionId, boxId: next.boxId },
  );
  await channel.send({ type: "BoxSuspended", sessionId: next.sessionId, boxId: next.boxId, diskBytes: 1 });

  await archive(oldest);
  await archive(next);
});
