import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { done, must } from "@tumpel/control-plane-seed/client";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import { GuestProtocol, TurnPageSchema } from "@tumpel/schemas";
import { startOwnTenantRun } from "./own-tenant.ts";
import { enrolTestHost } from "./test-host.ts";
import { claimTurn, completeTurn, finishTurn, runTurn, storeSnapshot } from "./turns.ts";

const run = await startOwnTenantRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

const { personas, secretSets } = await seed(run, profile("session"));
const channel = (await enrolTestHost(run, "Open")).dial();
after(() => channel.close());
await channel.welcome;

test("a stopped session takes its scheduled turn from its snapshot, and is archived after its last trigger goes", async () => {
  const persona = must(
    await run.api.POST("/v1/personas", {
      body: {
        name: `${run.prefix}lifecycle`,
        harness: "ClaudeCode",
        secretSetId: secretSets.agent?.secretSetId ?? "",
        connectorIds: [],
        sessionLifecycle: { idleSeconds: 1, suspendedSeconds: 1, stoppedSeconds: 1 },
      },
    }),
    "POST /v1/personas",
  );
  run.ledger.record("Persona", persona.personaId);
  const target = { personaId: persona.personaId, model: "haiku" };
  const started = must(
    await run.api.POST("/v1/sessions", {
      body: { ...target, repository: "ct-owner/sandbox", prompt: "First", tags: [run.prefix.slice(0, -1)] },
    }),
    "POST /v1/sessions",
  );
  const { sessionId } = started.session;
  run.ledger.record("Session", sessionId);

  const armAndStop = async (name: string, at: Date) => {
    const offer = await channel.next("TurnOffer");
    await channel.send({ type: "TurnClaim", turnId: offer.turnId, boxId: offer.boxId });
    await channel.next("TurnClaimed");
    const trigger = must(
      await run.api.POST("/v1/triggers", {
        body: {
          ...target,
          name: `${run.prefix}${name}`,
          source: { kind: "Schedule", when: { kind: "At", at: at.toISOString() } },
          prompt: "Wake up",
          sessionId,
        },
      }),
      "POST /v1/triggers",
    );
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
    await storeSnapshot(channel);
    const { boxId } = await channel.next("BoxSuspend");
    await channel.send({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1 });
    await channel.next("BoxTeardown");
    await channel.send({ type: "BoxGone", sessionId, boxId });
    return { offer, trigger };
  };

  const { trigger: first } = await armAndStop("wake", new Date(Date.now() + 10_000));
  const { offer: wake, trigger: last } = await armAndStop("last", new Date(Date.now() + 3_600_000));
  assert.deepEqual(
    { sessionId: wake.sessionId, prompt: wake.prompt, snapshots: wake.snapshots.length },
    { sessionId, prompt: "Wake up", snapshots: 1 },
  );

  const session = { params: { path: { sessionId } } };
  const turns = must(await run.api.GET("/v1/sessions/{sessionId}/turns", session), "GET turns");
  const senders = TurnPageSchema.parse(turns).items.map(({ sender }) => sender);
  assert.deepEqual(
    senders.map((sender) => (sender?.kind === "Trigger" ? sender.triggerId : sender?.kind)),
    [first.triggerId, "Person"],
  );
  await setTimeout(2000);
  assert.equal(must(await run.api.GET("/v1/sessions/{sessionId}", session), "GET session").state, "Stopped");
  done(
    await run.api.DELETE("/v1/triggers/{triggerId}", { params: { path: { triggerId: last.triggerId } } }),
    "DELETE /v1/triggers/{triggerId}",
  );
  let state = "Stopped";
  for (let attempt = 1; attempt <= 10 && state !== "Archived"; attempt += 1) {
    await setTimeout(attempt * 100);
    state = must(await run.api.GET("/v1/sessions/{sessionId}", session), "GET session").state;
  }
  assert.equal(state, "Archived");
});

test("a start and a warm session that nobody names a model for both wait for a newer host and run there", async () => {
  const { personaId = "", name = "" } = personas.agent ?? {};
  must(
    await run.api.PUT("/v1/personas/{personaId}", {
      params: { path: { personaId } },
      body: {
        name,
        connectorIds: [],
        files: [
          {
            source: "Inline",
            path: ".claude/settings.json",
            mediaType: "application/json",
            content: Buffer.from(JSON.stringify({ model: "sonnet" })).toString("base64"),
          },
        ],
      },
    }),
    "PUT /v1/personas/{personaId}",
  );
  const warm = must(
    await run.api.POST("/v1/sessions", {
      body: { personaId, repository: "ct-owner/sandbox", prompt: "First", tags: [run.prefix.slice(0, -1)] },
    }),
    "POST /v1/sessions",
  ).session;
  run.ledger.record("Session", warm.sessionId);
  const before = await runTurn(channel);
  assert.equal(before.model, "sonnet");
  must(
    await run.api.PUT("/v1/personas/{personaId}", {
      params: { path: { personaId } },
      body: { name, connectorIds: [], files: [] },
    }),
    "PUT /v1/personas/{personaId}",
  );
  must(
    await run.api.POST("/v1/sessions/{sessionId}/turns", {
      params: { path: { sessionId: warm.sessionId } },
      body: { prompt: "Second" },
    }),
    "POST /v1/sessions/{sessionId}/turns",
  );
  const queued = must(
    await run.api.POST("/v1/sessions", {
      body: { personaId, repository: "ct-owner/sandbox", prompt: "Only", tags: [run.prefix.slice(0, -1)] },
    }),
    "POST /v1/sessions",
  ).session;
  run.ledger.record("Session", queued.sessionId);
  assert.deepEqual({ state: queued.state, model: queued.model }, { state: "Queued", model: undefined });
  const statuses = must(
    await run.api.GET("/v1/session-statuses", { params: { query: { tag: [run.prefix.slice(0, -1)], limit: 50 } } }),
    "GET /v1/session-statuses",
  ).items;
  assert.deepEqual(
    statuses.map(({ sessionId, state }) => ({ sessionId, state })),
    [
      { sessionId: queued.sessionId, state: "Queued" },
      { sessionId: warm.sessionId, state: "Idle" },
    ],
  );

  const newer = await enrolTestHost(run, "Open", "newer-host");
  const newest = newer.dial(undefined, {
    guestProtocolOldest: GuestProtocol.Oldest,
    guestProtocolVersion: GuestProtocol.Version,
  });
  after(() => newest.close());
  const suspend = await channel.next("BoxSuspend");
  assert.deepEqual(
    { sessionId: suspend.sessionId, boxId: suspend.boxId },
    { sessionId: warm.sessionId, boxId: before.boxId },
  );
  await channel.send({ type: "BoxSuspended", sessionId: suspend.sessionId, boxId: suspend.boxId, diskBytes: 1024 });
  const offers = [await runTurn(newest), await runTurn(newest)];
  assert.deepEqual(
    new Map(offers.map((offer) => [offer.sessionId, "model" in offer])),
    new Map([
      [queued.sessionId, false],
      [warm.sessionId, false],
    ]),
  );
  const discard = await channel.next("BoxDiscard");
  assert.deepEqual(
    { sessionId: discard.sessionId, boxId: discard.boxId },
    { sessionId: warm.sessionId, boxId: before.boxId },
  );

  for (const { sessionId, boxId } of offers) {
    must(
      await run.api.POST("/v1/sessions/{sessionId}/archive", { params: { path: { sessionId } } }),
      "POST /v1/sessions/{sessionId}/archive",
    );
    await newest.next("BoxDiscard");
    await newest.send({ type: "BoxGone", sessionId, boxId });
  }
  must(
    await run.api.POST("/v1/hosts/{hostId}/revoke", { params: { path: { hostId: newer.hostId } } }),
    "POST /v1/hosts/{hostId}/revoke",
  );
});

test("a turn waits while its host has no slot, and a host that refused it gets it once more after a box goes", async () => {
  const start = async (prompt: string) => {
    const { session } = must(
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
    run.ledger.record("Session", session.sessionId);
    return session;
  };
  const refuse = async () => {
    const { turnId } = await channel.next("TurnOffer");
    await channel.send({
      type: "TurnFailed",
      turnId,
      reason: "PoolExhausted",
      detail: "all 2 TAP devices of this host are held by boxes",
      failedAt: new Date().toISOString(),
    });
    return turnId;
  };
  const turns = async (sessionId: string) =>
    must(
      await run.api.GET("/v1/sessions/{sessionId}/turns", { params: { path: { sessionId } } }),
      "GET /v1/sessions/{sessionId}/turns",
    ).items.map(({ turnId, state }) => ({ turnId, state }));
  const archive = async (sessionId: string, boxId: string) => {
    must(
      await run.api.POST("/v1/sessions/{sessionId}/archive", { params: { path: { sessionId } } }),
      "POST /v1/sessions/{sessionId}/archive",
    );
    await channel.next("BoxDiscard");
    await channel.send({ type: "BoxGone", sessionId, boxId });
  };

  await channel.beat({ sessionIds: ["first-box"], turnIds: [], claudeSetupIds: ["second-box"] });
  const waiting = await start("Wait for a slot");
  assert.equal(waiting.state, "Queued");
  const { name, lastTurnId } = waiting;
  if (name === undefined) assert.fail("the queued session has no name");
  const listed = await run.api.GET("/v1/sessions", {
    params: { query: { search: name, order: "NameAscending", limit: 50 } },
  });
  assert.deepEqual(
    must(listed, "GET /v1/sessions").items.map(({ sessionId }) => sessionId),
    [waiting.sessionId],
  );
  const inTurn = { params: { path: { turnId: lastTurnId } } };
  assert.deepEqual(must(await run.api.GET("/v1/turns/{turnId}/steers", inTurn), "GET steers").items, []);
  const transcript = async (turnId: string) =>
    must(
      await run.api.GET("/v1/sessions/{sessionId}/transcript", {
        params: { path: { sessionId: name }, query: { turnId, compact: true } },
      }),
      "GET transcript",
    );
  const unwritten = { form: "Compact", sessionId: waiting.sessionId, sessionState: "Queued", turns: [], cursor: 0 };
  assert.deepEqual(await transcript(lastTurnId), { ...unwritten, finished: false });
  assert.deepEqual(await transcript("another-turn"), { ...unwritten, finished: true });
  const inSession = { params: { path: { sessionId: waiting.sessionId } } };
  for (const path of ["snapshots", "credential-handovers", "stop-failures"] as const) {
    assert.deepEqual(must(await run.api.GET(`/v1/sessions/{sessionId}/${path}`, inSession), `GET ${path}`).items, []);
  }

  const oneFree = { sessionIds: ["first-box"], turnIds: [] };
  await channel.beat(oneFree);
  const refused = await refuse();
  const received = channel.received();
  await channel.beat(oneFree);
  assert.equal(channel.received(), received);
  assert.deepEqual(await turns(waiting.sessionId), [{ turnId: refused, state: "Offered" }]);

  const empty = { sessionIds: [], turnIds: [] };
  await channel.beat(empty);
  const ran = await runTurn(channel);
  assert.deepEqual(await turns(waiting.sessionId), [{ turnId: refused, state: "Completed" }]);
  assert.equal(must(await run.api.GET("/v1/sessions/{sessionId}", inSession), "GET session").name, name);
  await archive(waiting.sessionId, ran.boxId);

  const unclonable = await start("Fail to clone");
  const cloning = await claimTurn(channel);
  await channel.send({
    type: "TurnRepositoryCloneFailed",
    turnId: cloning.turnId,
    cause: "Other",
    detail: "the repository is gone",
    failedAt: new Date().toISOString(),
  });
  await channel.next("BoxDiscard");
  const next = await start("Wait for the failed box");
  const refusedNext = await refuse();
  const receivedNext = channel.received();
  await channel.beat(empty);
  await channel.beat(empty);
  assert.equal(channel.received(), receivedNext);
  await channel.send({ type: "BoxGone", sessionId: unclonable.sessionId, boxId: cloning.boxId });
  const ranNext = await runTurn(channel);
  assert.equal(ranNext.turnId, refusedNext);
  await archive(next.sessionId, ranNext.boxId);
});

test("a host short of memory frees the next idle box when the oldest one cannot store its snapshot", async () => {
  const start = async (prompt: string) => {
    const { session } = must(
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
    run.ledger.record("Session", session.sessionId);
    const offer = await claimTurn(channel);
    assert.equal(offer.sessionId, session.sessionId);
    return offer;
  };

  const oldest = await start("Oldest");
  await completeTurn(oldest, channel);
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

  const next = await start("Next");
  await finishTurn(next, channel);

  channel.beat({ sessionIds: [oldest.sessionId, next.sessionId], turnIds: [] }, 1024);
  const suspend = await channel.next("BoxSuspend");
  assert.deepEqual(
    { sessionId: suspend.sessionId, boxId: suspend.boxId },
    { sessionId: next.sessionId, boxId: next.boxId },
  );
  await channel.send({ type: "BoxSuspended", sessionId: next.sessionId, boxId: next.boxId, diskBytes: 1 });

  for (const { sessionId, boxId } of [oldest, next]) {
    must(
      await run.api.POST("/v1/sessions/{sessionId}/archive", { params: { path: { sessionId } } }),
      "POST /v1/sessions/{sessionId}/archive",
    );
    const discard = await channel.next("BoxDiscard");
    assert.deepEqual({ sessionId: discard.sessionId, boxId: discard.boxId }, { sessionId, boxId });
    await channel.send({ type: "BoxGone", sessionId, boxId });
  }
});
