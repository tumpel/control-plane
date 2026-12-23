import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { must } from "@tumpel/control-plane-seed/client";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import type { Channel } from "./channel.ts";
import { startOwnTenantRun } from "./own-tenant.ts";
import { enrolTestHost } from "./test-host.ts";
import { claimTurn, finishTurn, runTurn, storeSnapshot } from "./turns.ts";

test("a session finds its newest work on a host that refused its wake and lost the first discard", async (t) => {
  const refusedWake = await startOwnTenantRun("refused-wake");
  const { api, ledger, prefix } = refusedWake;
  t.after(() => ledger.clear(api));
  const { secretSets } = await seed(refusedWake, { ...profile("session"), personas: {} });
  const place = async (hostId: string, placement: "Open" | "Paused") =>
    must(
      await api.PATCH("/v1/hosts/{hostId}", { params: { path: { hostId } }, body: { placement } }),
      "PATCH /v1/hosts/{hostId}",
    );
  const first = await enrolTestHost(refusedWake, "Open", "refusing-host");
  const second = await enrolTestHost(refusedWake, "Paused", "other-host");
  const before = first.dial();
  after(() => before.close());
  const other = second.dial();
  after(() => other.close());
  await Promise.all([before.welcome, other.welcome]);

  const persona = must(
    await api.POST("/v1/personas", {
      body: {
        name: `${prefix}refused`,
        harness: "ClaudeCode",
        secretSetId: secretSets.agent?.secretSetId ?? "",
        connectorIds: [],
        sessionLifecycle: { idleSeconds: 1, suspendedSeconds: 3600, stoppedSeconds: 3600 },
      },
    }),
    "POST /v1/personas",
  );
  ledger.record("Persona", persona.personaId);
  const { sessionId } = must(
    await api.POST("/v1/sessions", {
      body: {
        personaId: persona.personaId,
        repository: "ct-owner/sandbox",
        model: "haiku",
        prompt: "First",
        tags: [prefix.slice(0, -1)],
      },
    }),
    "POST /v1/sessions",
  ).session;
  ledger.record("Session", sessionId);
  const session = { params: { path: { sessionId } } };
  const send = async (prompt: string) =>
    must(
      await api.POST("/v1/sessions/{sessionId}/turns", { ...session, body: { prompt } }),
      "POST /v1/sessions/{sessionId}/turns",
    );
  const suspend = async (on: Channel, boxId: string) => {
    await on.next("BoxSuspend");
    await on.send({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1 });
  };
  const refuse = async (on: Channel, reason: "PoolExhausted" | "HostUpdating") => {
    const { turnId } = await on.next("TurnOffer");
    const failedAt = new Date().toISOString();
    await on.send({ type: "TurnFailed", turnId, reason, detail: "this host took no turn", failedAt });
    return turnId;
  };

  const kept = await runTurn(before);
  await suspend(before, kept.boxId);
  await send("Newer");
  await place(first.hostId, "Paused");
  await place(second.hostId, "Open");
  const refused = await refuse(before, "PoolExhausted");
  await other.beat({ sessionIds: [], turnIds: [] });
  const newer = await other.next("TurnOffer");
  assert.equal(newer.turnId, refused);
  const lost = await before.next("BoxDiscard");
  assert.equal(lost.boxId, kept.boxId);

  before.close();
  const again = first.dial(undefined, undefined, before.received());
  after(() => again.close());
  const resent = await again.next("BoxDiscard");
  assert.equal(resent.boxId, kept.boxId);
  await again.send({ type: "BoxGone", sessionId, boxId: kept.boxId });

  await other.send({ type: "TurnClaim", turnId: newer.turnId, boxId: newer.boxId });
  await finishTurn(newer, other);
  await suspend(other, newer.boxId);
  const [stored] = must(
    await api.GET("/v1/sessions/{sessionId}/snapshots", {
      params: { path: { sessionId }, query: { turnId: newer.turnId } },
    }),
    "GET /v1/sessions/{sessionId}/snapshots",
  ).items;

  await place(first.hostId, "Open");
  await send("Returned");
  await refuse(other, "HostUpdating");
  const left = await other.next("BoxDiscard");
  assert.equal(left.boxId, newer.boxId);
  const returned = await claimTurn(again);
  assert.equal(returned.snapshots.at(-1)?.snapshotId, stored?.snapshotId ?? "no snapshot of the newer turn");

  await finishTurn(returned, again);
  await suspend(again, returned.boxId);
  await send("Refused again");
  await refuse(again, "PoolExhausted");
  must(await api.POST("/v1/sessions/{sessionId}/archive", session), "POST /v1/sessions/{sessionId}/archive");
  const archived = await again.next("BoxDiscard");
  assert.equal(archived.boxId, returned.boxId);
  await again.send({ type: "BoxGone", sessionId, boxId: returned.boxId });
});

test("a turn that lost transcript lines is cancelled on its host, so its session stops and starts the turn that waited", async (t) => {
  const lostLines = await startOwnTenantRun("lost-lines");
  const { api, ledger } = lostLines;
  t.after(() => ledger.clear(api));
  const { personas } = await seed(lostLines, profile("session"));
  const channel = (await enrolTestHost(lostLines, "Open")).dial();
  t.after(() => channel.close());
  await channel.welcome;
  const { session } = must(
    await api.POST("/v1/sessions", {
      body: {
        personaId: personas.agent?.personaId ?? "",
        repository: "ct-owner/sandbox",
        model: "haiku",
        prompt: "Lose lines",
      },
    }),
    "POST /v1/sessions",
  );
  const { sessionId } = session;
  ledger.record("Session", sessionId);
  const path = { params: { path: { sessionId } } };
  const { turnId, boxId, lastLineSeq } = await claimTurn(channel);
  const lines = [JSON.stringify({ type: "assistant", text: "Working" })];
  await channel.send({ type: "TurnLines", turnId, firstLineSeq: lastLineSeq + 1, lines });
  await channel.send({ type: "TurnLines", turnId, firstLineSeq: lastLineSeq + 3, lines });

  const stopping = must(await api.POST("/v1/sessions/{sessionId}/stop", path), "POST /v1/sessions/{sessionId}/stop");
  assert.equal(stopping.state, "Stopping");
  const waiting = must(
    await api.POST("/v1/sessions/{sessionId}/turns", { ...path, body: { prompt: "Go on" } }),
    "POST /v1/sessions/{sessionId}/turns",
  );
  assert.equal(waiting.state, "Offered");

  const cancel = await Promise.race([channel.next("TurnCancel"), setTimeout(5_000, null, { ref: false })]);
  assert.equal(cancel?.turnId, turnId, "the host was never told to end the failed turn, so its harness keeps the box");
  await channel.send({
    type: "TurnFailed",
    turnId,
    reason: "Cancelled",
    detail: "the harness ended on the cancel",
    failedAt: new Date().toISOString(),
  });
  await storeSnapshot(channel);
  assert.equal((await channel.next("BoxTeardown")).boxId, boxId);
  await channel.send({ type: "BoxGone", sessionId, boxId });

  const next = await claimTurn(channel);
  assert.equal(next.turnId, waiting.turnId);
  const running = must(await api.GET("/v1/sessions/{sessionId}", path), "GET /v1/sessions/{sessionId}");
  assert.equal(running.state, "Running");
  await finishTurn(next, channel);
  must(await api.POST("/v1/sessions/{sessionId}/archive", path), "POST /v1/sessions/{sessionId}/archive");
  assert.equal((await channel.next("BoxDiscard")).boxId, next.boxId);
  await channel.send({ type: "BoxGone", sessionId, boxId: next.boxId });
});
