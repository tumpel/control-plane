import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { type HostMessage, newLine } from "../../control-plane-test/test/channel.ts";
import { completeTurn, goTurn } from "../../control-plane-test/test/turns.ts";
import { env, harness, openTenant, planFor } from "./hosted-tenant.ts";
import { failure, openLine } from "./open-line.ts";

after(() => harness.close());

const NONE_HELD = { sessionIds: [], turnIds: [] };

const openWaiting = async (t: TestContext, id: string) => {
  const opened = await openLine(t, id);
  const { tenant, channel, line, startNow, send } = opened;
  const { sessionId } = await startNow();
  const running = await goTurn(channel(), sessionId);
  const { turn: waiting } = await send(sessionId, "later");
  const restartWhenAsked = async (step: () => Promise<unknown>): Promise<void> => {
    const asked = Promise.withResolvers<void>();
    line.beforeRead = () => {
      asked.resolve();
      return new Promise(() => undefined);
    };
    const lost = assert.rejects(step());
    await asked.promise;
    await assert.rejects(tenant().reset());
    await lost;
    line.beforeRead = undefined;
  };
  return { ...opened, sessionId, running, waiting, restartWhenAsked };
};

test("a turn that its host refused is offered again after a restart", async (t) => {
  const line = newLine();
  const { tenant, connect, start, turnOf } = await openTenant("refused", ["refused"]);
  const { sessionId } = await start({}, Date.now());
  const host = await connect("refused", [], line);
  t.after(host.close);
  await host.beat(NONE_HELD);
  const { turnId } = await host.next("TurnStart");
  const failedAt = new Date().toISOString();
  await host.send({ type: "TurnFailed", turnId, reason: "PoolExhausted", detail: "full", failedAt });
  line.turns.delete(turnId);
  await assert.rejects(tenant().reset());

  await host.beat(NONE_HELD);
  assert.equal((await host.next("TurnStart")).turnId, turnId);
  await goTurn(host, sessionId);
  assert.equal((await turnOf(turnId)).state, "Running");
});

for (const when of ["before", "after"] as const) {
  test(`a host is emptied and revoked when the tenant restarts ${when} the central database reads Revoked`, async (t) => {
    const id = `emptied-${when}`;
    const { tenant, call, store, channel, sessionId, running, waiting, turnOf, sessionOf } = await openWaiting(t, id);
    await tenant().hold("Revoked");
    const drainUntil = Date.now() + 3_600_000;
    const lost = assert.rejects(call("revokeHost", { hostId: id, hostName: id, drainUntil, alreadyRevoked: false }));
    await tenant().reached();
    await assert.rejects(tenant().reset());
    await lost;
    if (when === "before") await env.DB.prepare(`UPDATE hosts SET state = 'Enrolled' WHERE host_id = '${id}'`).run();

    await channel().beat({ sessionIds: [sessionId], turnIds: [running.turnId] });
    while ((await turnOf(waiting.turnId)).prompt !== "later") await pause(50);
    assert.equal((await turnOf(waiting.turnId)).reason, "HostRevoked");
    await completeTurn(running, channel());
    const { snapshotId, storageKey } = await channel().next("SnapshotRequest");
    await env.STORE.put(storageKey, "snapshot");
    await channel().send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
    const { boxId } = await channel().next("BoxTeardown");
    await Promise.allSettled([channel().send({ type: "BoxGone", sessionId, boxId })]);
    while ((await store("SELECT host_id FROM host_drains")).length > 0) await pause(50);
    assert.deepEqual(
      [(await turnOf(running.turnId)).state, (await sessionOf(sessionId)).state],
      ["Completed", "Stopped"],
    );
    await assert.rejects(channel().beat(NONE_HELD), /heartbeat got 403.*HostRevoked/);
  });
}

test("a host hears of a turn that was stopped just before a restart when it asks for it", async (t) => {
  const { call, channel, line, sessionId, running, waiting, send, complete, turnOf, restartWhenAsked } =
    await openWaiting(t, "stopped");
  const { turn: next } = await send(sessionId, "next");
  const { turnId } = waiting;
  await restartWhenAsked(() => call("cancelTurn", { turnId, cancelledBy: "a person", now: Date.now() }));
  assert.ok(line.turns.has(turnId));

  await complete(running);
  await channel().ready(sessionId, running.boxId);
  assert.deepEqual((await channel().next("TurnNotWanted")).turnIds, [turnId]);
  const { state, reason, prompt } = await turnOf(turnId);
  assert.deepEqual([state, reason, prompt], ["Failed", "Cancelled", "later"]);
  assert.equal((await goTurn(channel(), sessionId, running.boxId)).turnId, next.turnId);
});

for (const waits of ["prompt", "start"] as const) {
  test(`a waiting ${waits} that its host reports failed keeps its text through a restart`, async (t) => {
    const opened = await openWaiting(t, `reported-${waits}`);
    const { channel, startNow, turnsOf, turnOf, restartWhenAsked } = opened;
    const [{ turnId } = assert.fail("no turn waits")] =
      waits === "prompt" ? [opened.waiting] : await turnsOf((await startNow()).sessionId);
    const report: HostMessage = failure(turnId, "StorageFailed");
    await restartWhenAsked(() => channel().send(report));
    await channel().send(report);
    const { reason, prompt } = await turnOf(turnId);
    assert.deepEqual([reason, prompt], ["StorageFailed", waits === "prompt" ? "later" : "prompt"]);
  });
}

test("a subscription that waits for room hears of it when the tenant restarts just after a host has it", async (t) => {
  const { tenant, call, store, channel, startNow, complete } = await openLine(t, "roomed");
  const { sessionId } = await startNow();
  await complete(await goTurn(channel(), sessionId));
  const { subscription } = await planFor(call, sessionId, { events: ["CapacityAvailable"] });
  assert.ok(subscription);
  const roomWait = JSON.stringify({ sized: true, hostIds: ["roomed"], sizes: [] });
  const beat = (health: "Healthy" | "Deteriorated") =>
    channel().beat({ sessionIds: [sessionId], turnIds: [] }, undefined, undefined, { health });
  await beat("Deteriorated");
  await store(`UPDATE subscription_records SET details = json_set(details, '$.roomWait', json('${roomWait}'))`);
  await tenant().hold("Fleet");
  const lost = assert.rejects(beat("Healthy"));
  await tenant().reached();
  await assert.rejects(tenant().reset());
  await lost;

  await beat("Healthy");
  const wakes = (await tenant().takeQueued()).filter(({ work }) => work.type === "WakeSubscription");
  assert.deepEqual(
    wakes.map(({ work }) => work),
    [{ type: "WakeSubscription", subscriptionId: subscription.subscriptionId }],
  );
});

test("a webhook for an event without a session is called when the tenant restarts before the queue has it", async (t) => {
  const { tenant, call, connect } = await openTenant("webhook", ["webhook"]);
  await call("createWebhookEndpoint", {
    endpoint: { url: "https://webhook.invalid/", events: ["HostOnline"] },
    now: 1,
  });
  await tenant().failNext("Queue", Number.POSITIVE_INFINITY);
  const host = await connect("webhook", []);
  t.after(host.close);
  assert.deepEqual(await tenant().takeQueued(), []);
  await assert.rejects(tenant().reset());

  await host.beat(NONE_HELD);
  const calls = (await tenant().takeQueued()).filter(({ work }) => work.type === "CallWebhook");
  assert.equal(calls.length, 1);
});
