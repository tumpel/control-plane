import assert from "node:assert/strict";
import { after, test } from "node:test";
import { CloseCode } from "@tumpel/schemas";
import type { Channel } from "../../control-plane-test/test/channel.ts";
import { boxGone, claimOffer, env, harness, line, openTenant, planFor, QUEUED } from "./hosted-tenant.ts";

const LINES = 20;

after(() => harness.close());

test("two hosts that free room at once start every queued session and keep every transcript line", async (t) => {
  const hostIds = ["one", "two"];
  const { store, runTurn, queueSessions, connect, linesOf } = await openTenant("queued", hostIds);
  const channels = new Map<string, Channel>();
  for (const hostId of hostIds) {
    await runTurn(`full-${hostId}`, hostId, 16_000);
    await runTurn(`talking-${hostId}`, hostId, 64);
    const channel = await connect(hostId, [`full-${hostId}`, `talking-${hostId}`]);
    t.after(channel.close);
    channels.set(hostId, channel);
  }
  await queueSessions(QUEUED);

  const started = Promise.withResolvers<void>();
  let claims = 0;
  const claimOffers = async (channel: Channel): Promise<void> => {
    for (;;) {
      await claimOffer(channel);
      claims += 1;
      if (claims === QUEUED) started.resolve();
    }
  };
  await Promise.all([
    started.promise,
    ...[...channels].flatMap(([hostId, channel]) => [
      Promise.race([claimOffers(channel), started.promise]),
      channel.send(boxGone(`full-${hostId}`)),
      ...Array.from({ length: LINES }, (_, at) => channel.send(line(`talking-${hostId}`, at + 1))),
    ]),
  ]);

  assert.deepEqual(
    await store("SELECT state, count(*) AS turns FROM turn_records WHERE turn_id NOT LIKE 'full-%' GROUP BY state"),
    [{ state: "Running", turns: QUEUED + hostIds.length }],
  );
  for (const hostId of hostIds) assert.equal(await linesOf(`talking-${hostId}`), LINES);
});

for (const failure of ["Read", "Lookup"] as const) {
  test(`a queued turn starts on the next heartbeat when its preparation runs out of call depth at a ${failure}`, async (t) => {
    const hostId = `waits-${failure}`;
    const { tenant, store, runTurn, stopSession, queueSessions, connect } = await openTenant(hostId, [hostId]);
    await runTurn("full", hostId, 16_000);
    const channel = await connect(hostId, ["full"]);
    t.after(channel.close);
    await queueSessions(1);
    await stopSession("full");
    await tenant().failNext(failure);
    await channel.send(boxGone("full"));
    assert.deepEqual(await store("SELECT failed_tries FROM offer_tries"), [{ failed_tries: 1 }]);
    await Promise.all([claimOffer(channel), channel.beat({ sessionIds: [], turnIds: [] })]);
    assert.deepEqual(await store("SELECT * FROM offer_tries"), []);
  });
}

for (const { failure, reason, subscribed, refused } of [
  { failure: "Read", reason: "StorageFailed", subscribed: "Ended", refused: "Failed" },
  { failure: "Lookup", reason: "Undelivered", subscribed: "Active", refused: "Created" },
] as const) {
  test(`a queued turn whose preparation always fails at a ${failure} ends ${reason} after ten tries`, async (t) => {
    const hostId = `never-${failure}`;
    const opened = await openTenant(hostId, [hostId]);
    const { tenant, call, store, runTurn, stopSession, queueSessions, connect, turnOf } = opened;
    await runTurn("full", hostId, 16_000);
    const channel = await connect(hostId, ["full"]);
    t.after(channel.close);
    await queueSessions(1);
    const [queued] = (await store("SELECT session_id AS sessionId, turn_id AS turnId FROM queued_starts")) as {
      sessionId: string;
      turnId: string;
    }[];
    assert.ok(queued);
    const { subscription } = await planFor(call, queued.sessionId);
    assert.ok(subscription);
    await stopSession("full");
    await tenant().failNext(failure, Number.POSITIVE_INFINITY);
    await channel.send(boxGone("full"));
    const tries: unknown[] = [];
    for (let beats = 0; (await turnOf(queued.turnId)).state === "Offered" && beats < 20; beats += 1) {
      tries.push(...(await store("SELECT failed_tries FROM offer_tries")));
      await channel.beat({ sessionIds: [], turnIds: [] });
    }
    assert.deepEqual(
      tries,
      Array.from({ length: 9 }, (_, at) => ({ failed_tries: at + 1 })),
    );
    const turn = await turnOf(queued.turnId);
    assert.deepEqual({ state: turn.state, reason: turn.reason }, { state: "Failed", reason });
    assert.deepEqual(await store("SELECT * FROM offer_tries"), []);
    await tenant().failNext(failure, 0);
    const { subscriptionId } = subscription;
    const read = (await call("getSubscription", { subscriptionId })) as { subscription: { state: string } };
    assert.equal(read.subscription.state, subscribed);
    assert.equal((await planFor(call, queued.sessionId)).kind, refused);
  });
}

test("a queued turn starts after a release resets the tenant while the freed box's queue prepares it", async (t) => {
  const { tenant, runTurn, stopSession, queueSessions, connect } = await openTenant("released", ["released"]);
  await runTurn("full", "released", 16_000);
  const broken = await connect("released", ["full"]);
  await queueSessions(1);
  await stopSession("full");
  await tenant().hold("Lookup");
  void broken.send({ type: "BoxSuspended", sessionId: "full", boxId: "full", diskBytes: 1 });
  await tenant().reached();
  await assert.rejects(tenant().reset());
  assert.equal((await broken.closed).code, CloseCode.StoreFailed);

  const again = await connect("released", [], broken.received());
  t.after(again.close);
  await Promise.all(broken.unacked().map(again.send));
  await Promise.all([claimOffer(again), again.beat({ sessionIds: [], turnIds: [] })]);
});

test("a queued turn waits when its host closes and its credential is refused while the offer is prepared", async (t) => {
  const opened = await openTenant("lost", ["leaves", "stays"]);
  const { tenant, store, runTurn, stopSession, queueSessions, connect } = opened;
  await runTurn("full-leaves", "leaves", 16_000);
  await runTurn("full-stays", "stays", 16_000);
  const leaves = await connect("leaves", ["full-leaves"]);
  const stays = await connect("stays", ["full-stays"]);
  t.after(stays.close);
  await queueSessions(1);
  await stopSession("full-leaves");
  await tenant().hold("Lookup");
  void leaves.send(boxGone("full-leaves"));
  await tenant().reached();
  leaves.close();
  await env.HOST.getByName("leaves").untilClosed();
  await store("DELETE FROM secret_set_github_users");
  await tenant().release();

  await store("INSERT INTO secret_set_github_users SELECT secret_set_id, 1, 'user', 1 FROM secret_sets");
  await Promise.all([claimOffer(stays), stays.send(boxGone("full-stays"))]);
});

test("a turn that its updating host hands over waits for a host when the next one is gone", async (t) => {
  const { runTurn, queueSessions, connect } = await openTenant("handed", ["updates", "gone"]);
  await runTurn("full", "updates", 16_000);
  const updates = await connect("updates", ["full"]);
  t.after(updates.close);
  await queueSessions(1);
  void updates.send(boxGone("full"));
  const { turnId } = await updates.next("TurnOffer");
  const gone = await connect("gone", []);
  gone.close();
  await env.HOST.getByName("gone").untilClosed();
  const failedAt = new Date().toISOString();
  await updates.send({ type: "TurnFailed", turnId, reason: "HostUpdating", detail: "updating", failedAt });
  const { sessionId, boxId } = await updates.next("BoxDiscard");
  await Promise.all([claimOffer(updates), updates.send({ type: "BoxGone", sessionId, boxId })]);
});
