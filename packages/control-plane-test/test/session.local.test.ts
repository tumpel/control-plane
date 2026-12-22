import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, test } from "node:test";
import { must } from "@tumpel/control-plane-seed/client";
import { startRun } from "@tumpel/control-plane-seed/run";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import { GuestProtocol } from "@tumpel/schemas";
import { enrolTestHost } from "./test-host.ts";

const run = await startRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

const { personas } = await seed(run, profile("session"));
const host = await enrolTestHost(run, "Open");
const channel = host.dial();
after(() => channel.close());
await channel.welcome;

const storeSnapshot = async (on = channel) => {
  const snapshot = await on.next("SnapshotRequest");
  const bytes = Buffer.from("ct snapshot");
  assert.equal((await fetch(snapshot.uploadUrl, { method: "PUT", body: bytes })).status, 200);
  await on.send({
    type: "SnapshotDone",
    snapshotId: snapshot.snapshotId,
    sizeBytes: bytes.byteLength,
    digest: createHash("sha256").update(bytes).digest("hex"),
  });
};

const runTurn = async (on = channel) => {
  const offer = await on.next("TurnOffer");
  await on.send({ type: "TurnClaim", turnId: offer.turnId, boxId: offer.boxId });
  await on.next("TurnClaimed");
  const lines = [
    JSON.stringify({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Done" }),
  ];
  await on.send({ type: "TurnLines", turnId: offer.turnId, firstLineSeq: offer.lastLineSeq + 1, lines });
  await on.send({
    type: "TurnComplete",
    turnId: offer.turnId,
    lastLineSeq: offer.lastLineSeq + lines.length,
    completedAt: new Date().toISOString(),
  });
  await storeSnapshot(on);
  return offer;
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

const setPersonaSettings = async (settings: object | null) => {
  const { personaId = "", name = "" } = personas.agent ?? {};
  const files =
    settings === null
      ? []
      : [
          {
            source: "Inline" as const,
            path: ".claude/settings.json",
            mediaType: "application/json",
            content: JSON.stringify(settings),
          },
        ];
  must(
    await run.api.PUT("/v1/personas/{personaId}", {
      params: { path: { personaId } },
      body: { name, connectorIds: [], files },
    }),
    "PUT /v1/personas/{personaId}",
  );
};

const startUnnamed = async () => {
  const { session } = must(
    await run.api.POST("/v1/sessions", {
      body: {
        personaId: personas.agent?.personaId ?? "",
        repository: "ct-owner/sandbox",
        prompt: "First",
        tags: [run.prefix.slice(0, -1)],
      },
    }),
    "POST /v1/sessions",
  );
  run.ledger.record("Session", session.sessionId);
  return session;
};

test("a turn sent without a model runs the persona's model until a send names one", async () => {
  await setPersonaSettings({ model: "sonnet" });
  const { sessionId, model } = await startUnnamed();
  const session = { params: { path: { sessionId } } };
  const send = async (body: { prompt: string; model?: string }) =>
    must(
      await run.api.POST("/v1/sessions/{sessionId}/turns", { ...session, body }),
      "POST /v1/sessions/{sessionId}/turns",
    );
  await send({ prompt: "Second" });
  await setPersonaSettings({ model: "opus" });
  const first = await runTurn();
  const second = await runTurn();
  await send({ prompt: "Third", model: "haiku" });
  const third = await runTurn();
  await send({ prompt: "Fourth" });
  const fourth = await runTurn();
  assert.deepEqual(
    [model, first.model, second.model, third.model, fourth.model],
    ["sonnet", "sonnet", "opus", "haiku", "haiku"],
  );

  must(await run.api.POST("/v1/sessions/{sessionId}/archive", session), "POST /v1/sessions/{sessionId}/archive");
  await channel.next("BoxDiscard");
  await channel.send({ type: "BoxGone", sessionId, boxId: fourth.boxId });
});

test("a start nobody names a model for waits for a host that takes a turn without one", async () => {
  await setPersonaSettings(null);
  const { sessionId, state, model } = await startUnnamed();
  assert.deepEqual({ state, model }, { state: "Queued", model: undefined });
  const newer = await enrolTestHost(run, "Open", "newer-host");
  const newest = newer.dial(undefined, {
    guestProtocolOldest: GuestProtocol.Oldest,
    guestProtocolVersion: GuestProtocol.Version,
  });
  after(() => newest.close());
  const offer = await runTurn(newest);
  assert.deepEqual({ sessionId: offer.sessionId, named: "model" in offer }, { sessionId, named: false });

  const session = { params: { path: { sessionId } } };
  must(await run.api.POST("/v1/sessions/{sessionId}/archive", session), "POST /v1/sessions/{sessionId}/archive");
  await newest.next("BoxDiscard");
  await newest.send({ type: "BoxGone", sessionId, boxId: offer.boxId });
});
