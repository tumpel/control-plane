import assert from "node:assert/strict";
import { after, test } from "node:test";
import { must } from "@tumpel/control-plane-seed/client";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import type { Channel } from "./channel.ts";
import { startOwnTenantRun } from "./own-tenant.ts";
import { enrolTestHost } from "./test-host.ts";
import { claimTurn, finishTurn, runTurn } from "./turns.ts";

test("a session finds its newest work on a host that handed its turn over and lost the first discard", async (t) => {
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
  const handOver = async (on: Channel) => {
    const { turnId, boxId } = await claimTurn(on);
    const failedAt = new Date().toISOString();
    const refusal = { type: "TurnFailed", turnId, reason: "HostUpdating", detail: "updating", failedAt } as const;
    await assert.rejects(on.send(refusal), /not offered to it/);
    return { turnId, boxId };
  };

  const kept = await runTurn(before);
  await suspend(before, kept.boxId);
  await send("Newer");
  await place(first.hostId, "Paused");
  await place(second.hostId, "Open");
  const handedOver = await handOver(before);
  await other.beat({ sessionIds: [], turnIds: [] });
  const newer = await claimTurn(other);
  assert.equal(newer.turnId, handedOver.turnId);
  await before.next("BoxDiscard");

  before.close();
  const again = first.dial();
  after(() => again.close());
  const resent = [await again.next("BoxDiscard"), await again.next("BoxDiscard")];
  assert.deepEqual(new Set(resent.map(({ boxId }) => boxId)), new Set([kept.boxId, handedOver.boxId]));
  await again.send({ type: "BoxGone", sessionId, boxId: kept.boxId });
  const gone = again.send({ type: "BoxGone", sessionId, boxId: handedOver.boxId });
  await assert.rejects(gone, /not asked for/);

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
  const { boxId: leftId } = await handOver(other);
  const left = [await other.next("BoxDiscard"), await other.next("BoxDiscard")];
  assert.deepEqual(new Set(left.map(({ boxId }) => boxId)), new Set([newer.boxId, leftId]));
  const returned = await claimTurn(again);
  assert.equal(returned.snapshots.at(-1)?.snapshotId, stored?.snapshotId ?? "no snapshot of the newer turn");

  await finishTurn(returned, again);
  must(await api.POST("/v1/sessions/{sessionId}/archive", session), "POST /v1/sessions/{sessionId}/archive");
  const archived = await again.next("BoxDiscard");
  assert.equal(archived.boxId, returned.boxId);
  await again.send({ type: "BoxGone", sessionId, boxId: returned.boxId });
});
