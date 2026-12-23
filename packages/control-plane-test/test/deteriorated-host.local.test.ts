import assert from "node:assert/strict";
import { after, test } from "node:test";
import { must } from "@tumpel/control-plane-seed/client";
import { profile, seed } from "@tumpel/control-plane-seed/seed";
import { startOwnTenantRun } from "./own-tenant.ts";
import { enrolTestHost } from "./test-host.ts";
import { claimTurn, finishTurn, type TurnOffer } from "./turns.ts";

const startOnDeterioratingHost = async (name: string) => {
  const relief = await startOwnTenantRun(name);
  const { api, ledger } = relief;
  after(() => ledger.clear(api));
  const { personas } = await seed(relief, profile("session"));
  const first = (await enrolTestHost(relief, "Open", "deteriorating-host")).dial();
  after(() => first.close());
  const second = (await enrolTestHost(relief, "Open", "other-host")).dial();
  after(() => second.close());
  await Promise.all([first.welcome, second.welcome]);
  await second.beat({ sessionIds: ["first-box", "second-box"], turnIds: [] });

  const start = async (prompt: string) => {
    const { session } = must(
      await api.POST("/v1/sessions", {
        body: { personaId: personas.agent?.personaId ?? "", repository: "ct-owner/sandbox", model: "haiku", prompt },
      }),
      "POST /v1/sessions",
    );
    ledger.record("Session", session.sessionId);
    const offer = await claimTurn(first);
    assert.equal(offer.sessionId, session.sessionId);
    return offer;
  };
  const send = async (sessionId: string, prompt: string) =>
    must(
      await api.POST("/v1/sessions/{sessionId}/turns", { params: { path: { sessionId } }, body: { prompt } }),
      "POST /v1/sessions/{sessionId}/turns",
    );
  const stateOf = async (sessionId: string) =>
    must(await api.GET("/v1/sessions/{sessionId}", { params: { path: { sessionId } } }), "GET session").state;
  const deteriorate = (offers: TurnOffer[], turnIds: string[]) =>
    first.beat({ sessionIds: offers.map(({ sessionId }) => sessionId), turnIds }, 16_384, undefined, {
      health: "Deteriorated",
    });
  const suspend = async ({ sessionId, boxId }: TurnOffer) => {
    const order = await first.next("BoxSuspend");
    assert.deepEqual({ sessionId: order.sessionId, boxId: order.boxId }, { sessionId, boxId });
    await first.send({ type: "BoxSuspended", sessionId, boxId, diskBytes: 1 });
  };
  return { api, first, second, start, send, stateOf, deteriorate, suspend };
};

test("a Deteriorated host gives up its idle boxes, and a turn that waits for it starts on another host once one has room", async () => {
  const { api, first, second, start, send, stateOf, deteriorate, suspend } =
    await startOnDeterioratingHost("deteriorated");
  const running = await start("Keep running");
  const before = await start("First");
  await deteriorate([running, before], [running.turnId, before.turnId]);
  const waiting = await send(before.sessionId, "Second");
  await finishTurn(before, first);

  const received = first.received();
  await second.beat({ sessionIds: ["first-box", "second-box"], turnIds: [] });
  await deteriorate([running, before], [running.turnId]);
  assert.equal(first.received(), received);
  assert.equal(await stateOf(before.sessionId), "Idle");

  await second.beat({ sessionIds: [], turnIds: [] });
  await suspend(before);
  const moved = await claimTurn(second);
  const [stored] = must(
    await api.GET("/v1/sessions/{sessionId}/snapshots", { params: { path: { sessionId: before.sessionId } } }),
    "GET /v1/sessions/{sessionId}/snapshots",
  ).items;
  assert.equal(moved.turnId, waiting.turnId);
  assert.equal(moved.snapshots.at(-1)?.snapshotId, stored?.snapshotId ?? "no snapshot of the first turn");
  assert.equal((await first.next("BoxDiscard")).boxId, before.boxId);
  await first.send({ type: "BoxGone", sessionId: before.sessionId, boxId: before.boxId });
  await finishTurn(moved, second);

  await deteriorate([running], [running.turnId]);
  assert.equal(await stateOf(running.sessionId), "Running");
  await finishTurn(running, first);
  await deteriorate([running], []);
  await suspend(running);
  assert.equal(await stateOf(running.sessionId), "Suspended");
});

test("a box that cannot store its snapshot stays on its Deteriorated host, which gives up the next idle box", async () => {
  const { first, second, start, send, stateOf, deteriorate, suspend } =
    await startOnDeterioratingHost("unstored-snapshot");
  const unstored = await start("Lose the harness");
  const next = await start("Next");
  await deteriorate([unstored, next], [unstored.turnId, next.turnId]);
  await send(unstored.sessionId, "Wait");
  await second.beat({ sessionIds: [], turnIds: [] });
  await first.send({
    type: "TurnFailed",
    turnId: unstored.turnId,
    reason: "HarnessExited",
    detail: "the harness exited with 1",
    failedAt: new Date().toISOString(),
  });
  const asked = await first.next("SnapshotRequest");
  assert.equal(asked.sessionId, unstored.sessionId);
  await finishTurn(next, first);
  for (let beat = 0; beat < 3; beat++) await deteriorate([unstored, next], []);

  await first.send({
    type: "SnapshotFailed",
    snapshotId: asked.snapshotId,
    reason: "SnapshotUnwritable",
    detail: "the snapshot directory is missing",
    failedAt: new Date().toISOString(),
  });
  const received = first.received();
  await deteriorate([unstored, next], []);
  await suspend(next);
  await deteriorate([unstored], []);
  assert.equal(first.received(), received + 1);
  assert.equal(await stateOf(unstored.sessionId), "Idle");
});
