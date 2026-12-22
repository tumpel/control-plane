import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, test } from "node:test";
import { apiUrl, must } from "@tumpel/control-plane-seed/client";
import { startRun } from "@tumpel/control-plane-seed/run";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import type { components, paths } from "@tumpel/openapi/paths";
import createClient from "openapi-fetch";
import { type ControlMessage, enrolTestHost } from "./test-host.ts";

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
};

type TurnOffer = Extract<ControlMessage, { type: "TurnOffer" }>;

const claimTurn = async (): Promise<TurnOffer> => {
  const offer = await channel.next("TurnOffer");
  await channel.send({ type: "TurnClaim", turnId: offer.turnId, boxId: offer.boxId });
  await channel.next("TurnClaimed");
  return offer;
};

const finishTurn = async (offer: TurnOffer): Promise<void> => {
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
    const offer = await claimTurn();
    await finishTurn(offer);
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

test("a turn edits sessions in bulk and reads one outcome per distinct session in request order", async () => {
  const personaId = personas.agent?.personaId ?? "";
  must(
    await run.api.PATCH("/v1/personas/{personaId}", { params: { path: { personaId } }, body: { tumpelMcp: true } }),
    "PATCH /v1/personas/{personaId}",
  );
  const start = async (prompt: string) => {
    const { session } = must(
      await run.api.POST("/v1/sessions", {
        body: { personaId, repository: "ct-owner/sandbox", model: "haiku", prompt, tags: [run.prefix.slice(0, -1)] },
      }),
      "POST /v1/sessions",
    );
    run.ledger.record("Session", session.sessionId);
    return claimTurn();
  };
  const idle = await start("Finish");
  await finishTurn(idle);
  const running = await start("Keep running");

  const connector = running.credential.connectors.find(({ connectorId }) => connectorId === "tumpel");
  if (connector === undefined) assert.fail("the offer carries no tumpel connector");
  const traded = await fetch(connector.tokenUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${connector.tokenCredential}` },
  });
  assert.equal(traded.status, 200);
  const { accessToken }: components["schemas"]["ConnectorAccessToken"] = await traded.json();
  const turn = createClient<paths>({ baseUrl: apiUrl, headers: { authorization: `Bearer ${accessToken}` } });

  const unknown = "00000000-0000-4000-8000-000000000000";
  const sessionIds = [idle.sessionId, unknown, running.sessionId, idle.sessionId];
  const tags = [run.prefix.slice(0, -1), "ct-bulk"];
  const tagged = must(
    await turn.POST("/v1/sessions/bulk-edit", { body: { sessionIds, edit: { kind: "SetTags", tags } } }),
    "POST /v1/sessions/bulk-edit",
  );
  assert.deepEqual(
    tagged.results.map((result) => [
      result.sessionId,
      result.kind === "Edited" ? result.session.tags.toSorted() : result.problem.code,
    ]),
    [
      [idle.sessionId, tags.toSorted()],
      [unknown, "NotFound"],
      [running.sessionId, tags.toSorted()],
    ],
  );

  const archived = must(
    await turn.POST("/v1/sessions/bulk-edit", { body: { sessionIds, edit: { kind: "Archive" } } }),
    "POST /v1/sessions/bulk-edit",
  );
  assert.deepEqual(
    archived.results.map((result) => [
      result.sessionId,
      result.kind === "Edited" ? result.session.state : result.problem.code,
    ]),
    [
      [idle.sessionId, "Archived"],
      [unknown, "NotFound"],
      [running.sessionId, "SessionNotStopped"],
    ],
  );
  await channel.next("BoxDiscard");
  await channel.send({ type: "BoxGone", sessionId: idle.sessionId, boxId: idle.boxId });

  await finishTurn(running);
});
