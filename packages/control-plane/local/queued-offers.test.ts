import assert from "node:assert/strict";
import { after, test } from "node:test";
import { CloseCode } from "@tumpel/schemas";
import type { Channel, HostMessage } from "../../control-plane-test/test/channel.ts";
import { boxGone, env, HOUR, harness, openTenant, QUEUED, turnRequests } from "./hosted-tenant.ts";

type Created = { kind: string; subscription?: { subscriptionId: string } };

const RESULT = JSON.stringify({ type: "result", subtype: "success", is_error: false });
const LINES = 20;
const SOFT_WRITES = 2;
const MINUTE = 60_000;

after(() => harness.close());

const iso = (): string => new Date().toISOString();

const claimOffer = async (channel: Channel): Promise<void> => {
  const { turnId, boxId } = await channel.next("TurnOffer");
  await channel.send({ type: "TurnClaim", turnId, boxId });
  await channel.next("TurnClaimed");
};

const line = (turnId: string, firstLineSeq: number): HostMessage => ({
  type: "TurnLines",
  turnId,
  firstLineSeq,
  lines: ["{}"],
});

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

test("a turn keeps every line when the tenant runs out of call depth while it handles one", async (t) => {
  const { tenant, runTurn, connect, linesOf } = await openTenant("talks", ["talks"]);
  await runTurn("talking", "talks", 64);
  const broken = await connect("talks", ["talking"]);
  await tenant().failNext("Depth");
  for (const at of [1, 2, 3]) void broken.send(line("talking", at));
  assert.equal((await broken.closed).code, CloseCode.StoreFailed);

  const again = await connect("talks", ["talking"], broken.received());
  t.after(again.close);
  await Promise.all(broken.unacked().map(again.send));
  assert.equal(await linesOf("talking"), 3);
});

for (const messageType of ["TurnLines", "TurnComplete", "SnapshotDone"] as const) {
  for (const when of ["Before", "After"] as const) {
    test(`a turn completes with every line when a release resets the tenant ${when.toLowerCase()} it handles ${messageType}`, async (t) => {
      const id = `ends-${messageType}-${when}`;
      const { tenant, runTurn, connect, turnOf } = await openTenant(id, [id]);
      await runTurn("ending", id, 64);
      let channel = await connect(id, ["ending"]);
      t.after(() => channel.close());
      const deliver = async (message: HostMessage): Promise<void> => {
        if (message.type !== messageType) return channel.send(message);
        await tenant().resetOn({ messageType, when });
        void channel.send(message);
        assert.equal((await channel.closed).code, CloseCode.StoreFailed);
        const unacked = channel.unacked();
        channel = await connect(id, ["ending"], channel.received());
        await Promise.all(unacked.map(channel.send));
      };

      await deliver({ type: "TurnLines", turnId: "ending", firstLineSeq: 1, lines: ["{}", RESULT] });
      await deliver({ type: "TurnComplete", turnId: "ending", lastLineSeq: 2, completedAt: new Date().toISOString() });
      const { snapshotId, storageKey } = await channel.next("SnapshotRequest");
      await env.STORE.put(storageKey, "snapshot");
      await deliver({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });

      const { state, lineCount } = await turnOf("ending");
      assert.deepEqual({ state, lineCount }, { state: "Completed", lineCount: 2 });
    });
  }
}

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

const sendAs = async (
  request: Awaited<ReturnType<typeof turnRequests>>,
  sessionId: string,
): Promise<{ turnId: string; state: string }> => {
  const response = await request(`/v1/sessions/${sessionId}/turns`, { method: "POST", body: '{"prompt":"next"}' });
  assert.equal(response.status, 200);
  return (await response.json()) as { turnId: string; state: string };
};

test("a turn sent while its host restarts waits, can be cancelled, and is offered once when the host is back", async (t) => {
  const { call, runTurn, start, sessionOf, connect, turnOf } = await openTenant("restarts", ["restarts"]);
  await runTurn("caller", "restarts", 64);
  const before = await connect("restarts", ["caller"]);
  const { sessionId } = await start();
  const ran = await before.next("TurnOffer");
  await before.send({ type: "TurnClaim", turnId: ran.turnId, boxId: ran.boxId });
  await before.next("TurnClaimed");
  await before.send({
    type: "TurnFailed",
    turnId: ran.turnId,
    reason: "HarnessExited",
    detail: "ended",
    failedAt: iso(),
  });
  assert.equal((await sessionOf(sessionId)).state, "Idle");
  before.close();
  await env.HOST.getByName("restarts").untilClosed();

  const request = await turnRequests("restarts", "caller", Date.now());
  const cancelled = await sendAs(request, sessionId);
  assert.equal(cancelled.state, "Offered");
  await call("cancelTurn", { turnId: cancelled.turnId, cancelledBy: "a person", now: Date.now() });
  assert.equal((await turnOf(cancelled.turnId)).reason, "Cancelled");
  const waiting = await sendAs(request, sessionId);
  assert.equal(waiting.state, "Offered");

  const back = await connect("restarts", ["caller", sessionId], before.received());
  t.after(back.close);
  const { turnId, boxId } = await back.next("TurnOffer");
  assert.deepEqual([turnId, boxId], [waiting.turnId, ran.boxId]);
  await back.send({ type: "TurnClaim", turnId, boxId });
  await back.next("TurnClaimed");
  await back.send({ type: "TurnFailed", turnId, reason: "HarnessExited", detail: "ended", failedAt: iso() });
  const next = await sendAs(request, sessionId);
  assert.equal((await back.next("TurnOffer")).turnId, next.turnId);
});

test("a turn that waits for a host that is gone runs on another host when its work is stored", async (t) => {
  const { call, runTurn, start, sessionOf, connect, turnOf } = await openTenant("stored", [
    "home-stored",
    "other-stored",
  ]);
  const before = await connect("home-stored", []);
  const { sessionId } = await start();
  const ran = await before.next("TurnOffer");
  await before.send({ type: "TurnClaim", turnId: ran.turnId, boxId: ran.boxId });
  await before.next("TurnClaimed");
  await before.send({ type: "TurnRepositoryReady", turnId: ran.turnId });
  await before.send({ type: "TurnLines", turnId: ran.turnId, firstLineSeq: 1, lines: [RESULT] });
  await before.send({ type: "TurnComplete", turnId: ran.turnId, lastLineSeq: 1, completedAt: iso() });
  const { snapshotId, storageKey } = await before.next("SnapshotRequest");
  await env.STORE.put(storageKey, "snapshot");
  await before.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
  assert.equal((await sessionOf(sessionId)).state, "Idle");
  await runTurn("caller", "other-stored", 64);
  const away = await connect("other-stored", ["caller"]);
  t.after(away.close);
  before.close();
  await env.HOST.getByName("home-stored").untilClosed();

  const waiting = await sendAs(await turnRequests("stored", "caller", Date.now()), sessionId);
  await call("hostGone", { hostId: "home-stored", heardAt: iso() });
  assert.equal((await turnOf(waiting.turnId)).state, "Offered");
  const offer = await away.next("TurnOffer");
  assert.equal(offer.turnId, waiting.turnId);
  assert.notEqual(offer.boxId, ran.boxId);

  const back = await connect("home-stored", [], before.received());
  t.after(back.close);
  assert.equal((await back.next("BoxDiscard")).boxId, ran.boxId);
});

test("a turn that waits for a host that is gone stays on that host when its work is not stored", async (t) => {
  const { call, runTurn, start, sessionOf, connect, turnOf } = await openTenant("unstored", [
    "home-unstored",
    "other-unstored",
  ]);
  const before = await connect("home-unstored", []);
  const { sessionId } = await start();
  const ran = await before.next("TurnOffer");
  await before.send({ type: "TurnClaim", turnId: ran.turnId, boxId: ran.boxId });
  await before.next("TurnClaimed");
  await before.send({ type: "TurnRepositoryReady", turnId: ran.turnId });
  await before.send({ type: "TurnLines", turnId: ran.turnId, firstLineSeq: 1, lines: [RESULT] });
  await before.send({ type: "TurnComplete", turnId: ran.turnId, lastLineSeq: 1, completedAt: iso() });
  const { snapshotId } = await before.next("SnapshotRequest");
  const reason = "UploadRejected";
  await before.send({ type: "SnapshotFailed", snapshotId, reason, detail: "refused", failedAt: iso() });
  assert.equal((await sessionOf(sessionId)).state, "Idle");
  await runTurn("caller", "other-unstored", 64);
  const away = await connect("other-unstored", ["caller"]);
  t.after(away.close);
  before.close();
  await env.HOST.getByName("home-unstored").untilClosed();

  const waiting = await sendAs(await turnRequests("unstored", "caller", Date.now()), sessionId);
  await call("hostGone", { hostId: "home-unstored", heardAt: iso() });
  assert.equal((await turnOf(waiting.turnId)).state, "Unknown");

  const back = await connect("home-unstored", [], before.received());
  t.after(back.close);
  const { turnId, boxId } = await back.next("TurnOffer");
  assert.deepEqual([turnId, boxId], [waiting.turnId, ran.boxId]);
});

test("a turn whose host is marked gone during its offer moves on the next heartbeat of a quiet host", async (t) => {
  const { tenant, call, runTurn, start, sessionOf, connect, turnOf } = await openTenant("midway", [
    "home-midway",
    "other-midway",
  ]);
  const before = await connect("home-midway", []);
  const { sessionId } = await start();
  const ran = await before.next("TurnOffer");
  await before.send({ type: "TurnClaim", turnId: ran.turnId, boxId: ran.boxId });
  await before.next("TurnClaimed");
  await before.send({ type: "TurnRepositoryReady", turnId: ran.turnId });
  await before.send({ type: "TurnLines", turnId: ran.turnId, firstLineSeq: 1, lines: [RESULT] });
  await before.send({ type: "TurnComplete", turnId: ran.turnId, lastLineSeq: 1, completedAt: iso() });
  const { snapshotId, storageKey } = await before.next("SnapshotRequest");
  await env.STORE.put(storageKey, "snapshot");
  await before.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
  assert.equal((await sessionOf(sessionId)).state, "Idle");
  await runTurn("caller", "other-midway", 64);
  const away = await connect("other-midway", ["caller"]);
  t.after(away.close);
  before.close();
  await env.HOST.getByName("home-midway").untilClosed();
  await away.beat({ sessionIds: ["caller"], turnIds: ["caller"] });

  const request = await turnRequests("midway", "caller", Date.now());
  await tenant().hold("Wake");
  const sending = sendAs(request, sessionId);
  await tenant().reached();
  await call("hostGone", { hostId: "home-midway", heardAt: iso() });
  await tenant().release();
  const { turnId } = await sending;
  assert.equal((await turnOf(turnId)).state, "Unknown");

  await away.beat({ sessionIds: ["caller"], turnIds: ["caller"] });
  assert.equal((await turnOf(turnId)).state, "Offered");
  assert.equal((await away.next("TurnOffer")).turnId, turnId);
});

test("a turn that waits for its restarting host ends HostRevoked when that host is revoked", async () => {
  const { call, runTurn, start, sessionOf, connect, turnOf } = await openTenant("revoked", ["revoked"]);
  await runTurn("caller", "revoked", 64);
  const before = await connect("revoked", ["caller"]);
  const { sessionId } = await start();
  const ran = await before.next("TurnOffer");
  await before.send({ type: "TurnClaim", turnId: ran.turnId, boxId: ran.boxId });
  await before.next("TurnClaimed");
  await before.send({
    type: "TurnFailed",
    turnId: ran.turnId,
    reason: "HarnessExited",
    detail: "ended",
    failedAt: iso(),
  });
  assert.equal((await sessionOf(sessionId)).state, "Idle");
  before.close();
  await env.HOST.getByName("revoked").untilClosed();

  const { turnId } = await sendAs(await turnRequests("revoked", "caller", Date.now()), sessionId);
  const now = Date.now();
  await call("revokeHost", { hostId: "revoked", hostName: "revoked", drainUntil: now, alreadyRevoked: false });
  const { state, reason, detail } = await turnOf(turnId);
  assert.deepEqual([state, reason], ["Failed", "HostRevoked"]);
  assert.match(detail ?? "", /this turn never ran; start a new session/);
});

const planFor = async (
  call: (operation: string, input: object) => Promise<object>,
  sessionId: string,
  { now = Date.now(), lifetimeMs = HOUR, events = ["TurnFailed"], crewTags = [] as string[] } = {},
) => {
  const expiresAt = new Date(now + lifetimeMs).toISOString();
  const subscription = { sessionId, prompt: "The plan", goal: "goal", events, crewTags, expiresAt };
  return ((await call("createSubscription", { subscription, now })) as { created: Created }).created;
};

test("a queued session takes a subscription, and its first delivery holds the crew event that came before it ran", async (t) => {
  const { call, store, runTurn, stopSession, queueSessions, connect } = await openTenant("planned", ["planned"]);
  await runTurn("full", "planned", 16_000);
  await runTurn("crew", "planned", 64);
  const channel = await connect("planned", ["full", "crew"]);
  t.after(channel.close);
  await queueSessions(1);
  const [queued] = (await store("SELECT session_id AS sessionId FROM queued_starts")) as { sessionId: string }[];
  assert.ok(queued);

  const created = await planFor(call, queued.sessionId);
  assert.equal(created.kind, "Created");
  const subscriptionId = created.subscription?.subscriptionId;
  const failedAt = new Date().toISOString();
  await channel.send({ type: "TurnFailed", turnId: "crew", reason: "HarnessExited", detail: "crew broke", failedAt });
  await call("pauseSubscription", { subscriptionId, message: "wait", now: Date.now() });
  await call("resumeSubscription", { subscriptionId, now: Date.now() });
  const { subscriptions } = (await call("listSubscriptions", { filter: { sessionId: queued.sessionId } })) as {
    subscriptions: { subscriptionId: string; state: string }[];
  };
  assert.deepEqual(
    subscriptions.map(({ subscriptionId, state }) => ({ subscriptionId, state })),
    [{ subscriptionId, state: "Active" }],
  );

  await stopSession("full");
  void channel.send(boxGone("full"));
  const { turnId, boxId } = await channel.next("TurnOffer");
  await channel.send({ type: "TurnClaim", turnId, boxId });
  await channel.send({ type: "TurnFailed", turnId, reason: "HarnessExited", detail: "first turn ended", failedAt });
  const delivery = await channel.next("TurnOffer");
  assert.equal(delivery.sessionId, queued.sessionId);
  assert.match(delivery.prompt, /The plan[\s\S]*crew broke/);
});

test("a crew session that passes the soft limit shows in its foreman's next turn and in the events of that session", async (t) => {
  const { tenant, call, store, runTurn, stopSession, queueSessions, connect } = await openTenant("noisy", ["noisy"]);
  await runTurn("full", "noisy", 16_000);
  await runTurn("crew", "noisy", 64);
  await store(
    "UPDATE session_records SET details = json_set(details, '$.tags', json_array('crew:x')) WHERE session_id = 'crew'",
  );
  await store("UPDATE personas SET tumpel_mcp = 1");
  const channel = await connect("noisy", ["full", "crew"]);
  t.after(channel.close);
  await queueSessions(1);
  const [queued] = (await store("SELECT session_id AS sessionId FROM queued_starts")) as { sessionId: string }[];
  assert.ok(queued);
  const created = await planFor(call, queued.sessionId, { events: ["SoftLimitPassed"], crewTags: ["crew:x"] });
  assert.equal(created.kind, "Created");

  const writes = {
    soft: { perMinute: SOFT_WRITES, burst: SOFT_WRITES },
    hard: { perMinute: 2 * SOFT_WRITES, burst: 2 * SOFT_WRITES },
  };
  await env.DB.prepare(
    `INSERT INTO tenant_limit_overrides (tenant_id, overrides, updated_at) VALUES ('noisy', '${JSON.stringify({ writes })}', 1)`,
  ).run();
  const request = await turnRequests("noisy", "crew", await tenant().pass(MINUTE));
  for (let sent = 0; sent <= SOFT_WRITES; sent += 1) {
    const response = await request("/v1/crews/none", { method: "DELETE" });
    assert.equal(response.status, 404);
  }

  const filter = { events: [], sessionId: "crew", triggerId: null, afterEventId: 0 };
  const { listed } = (await call("listEvents", filter)) as { listed: { page: { events: object[] } } };
  const signal = listed.page.events.find((event) => "event" in event && event.event === "SoftLimitPassed");
  assert.ok(signal);
  assert.deepEqual("most" in signal && signal.most, {
    client: { kind: "Session", sessionId: "crew" },
    used: SOFT_WRITES + 1,
    calls: [{ call: "DELETE /v1/crews/{crewId}", used: SOFT_WRITES + 1 }],
  });

  await stopSession("full");
  void channel.send(boxGone("full"));
  const { turnId, boxId } = await channel.next("TurnOffer");
  await channel.send({ type: "TurnClaim", turnId, boxId });
  const failedAt = new Date().toISOString();
  await channel.send({ type: "TurnFailed", turnId, reason: "HarnessExited", detail: "first turn ended", failedAt });
  const delivery = await channel.next("TurnOffer");
  assert.equal(delivery.sessionId, queued.sessionId);
  assert.ok(delivery.prompt.includes(JSON.stringify(signal)));
});

test("a crew session that passes the soft limits on wake-up triggers shows in its foreman's next turn and in the limits, with who holds most", async (t) => {
  const { tenant, call, store, runTurn, stopSession, queueSessions, connect } = await openTenant("waits", ["waits"]);
  await runTurn("full", "waits", 16_000);
  await runTurn("crew", "waits", 64);
  await store(
    "UPDATE session_records SET details = json_set(details, '$.tags', json_array('crew:x')) WHERE session_id = 'crew'",
  );
  await store("UPDATE personas SET tumpel_mcp = 1");
  const channel = await connect("waits", ["full", "crew"]);
  t.after(channel.close);
  await queueSessions(1);
  const [queued] = (await store("SELECT session_id AS sessionId FROM queued_starts")) as { sessionId: string }[];
  assert.ok(queued);
  const created = await planFor(call, queued.sessionId, { events: ["WakeTriggersNearLimit"], crewTags: ["crew:x"] });
  assert.equal(created.kind, "Created");

  const limits = { wakeTriggersPerSession: { soft: 1, hard: 5 }, wakeTriggersPerTenant: { soft: 3, hard: 5 } };
  await env.DB.prepare(
    `INSERT INTO tenant_limit_overrides (tenant_id, overrides, updated_at) VALUES ('waits', '${JSON.stringify(limits)}', 1)`,
  ).run();
  const request = await turnRequests("waits", "crew", await tenant().pass(MINUTE));
  const source = { kind: "GitHub", event: "status", conditions: [] };
  const by = { principalId: "principal", caller: { kind: "Person", principalId: "principal" }, now: Date.now() };
  const wake = (triggerId: string) => ({ triggerId, source, prompt: "Look" });
  await call("setWakeTriggers", { sessionId: "full", wakeName: "pr-1", triggers: [wake("one")], ...by });
  await call("setWakeTriggers", { sessionId: "crew", wakeName: "pr-2", triggers: [wake("two"), wake("three")], ...by });
  const trigger = { name: "review", source, personaId: "persona", sessionId: "crew", prompt: "Look" };
  const { created: added } = (await call("createTrigger", { trigger, ...by })) as { created: Created };
  assert.equal(added.kind, "Created");

  const { signals } = (await (await request("/v1/limits", {})).json()) as {
    signals: { eventId: number; createdAt: number }[];
  };
  const signal = { event: "WakeTriggersNearLimit", tenantId: "waits", sessionId: "crew", hard: 5 };
  const inTenant = [
    { sessionId: "crew", used: 3 },
    { sessionId: "full", used: 1 },
  ];
  assert.deepEqual(
    signals.map(({ eventId: _eventId, createdAt: _createdAt, ...passed }) => passed),
    [
      { ...signal, scope: "Tenant", used: 4, soft: 3, holders: inTenant },
      { ...signal, scope: "Session", used: 2, soft: 1, holders: [{ sessionId: "crew", used: 2 }] },
    ],
  );

  await stopSession("full");
  void channel.send(boxGone("full"));
  const { turnId, boxId } = await channel.next("TurnOffer");
  await channel.send({ type: "TurnClaim", turnId, boxId });
  const failedAt = new Date().toISOString();
  await channel.send({ type: "TurnFailed", turnId, reason: "HarnessExited", detail: "first turn ended", failedAt });
  const delivery = await channel.next("TurnOffer");
  assert.equal(delivery.sessionId, queued.sessionId);
  for (const each of signals) assert.ok(delivery.prompt.includes(JSON.stringify(each)), delivery.prompt);
});

for (const ending of ["stopSession", "archiveSession", "cancelTurn", "deleteSession"]) {
  test(`${ending} on a queued start ends its subscription and leaves none of it behind`, async (t) => {
    const hostId = `ends-${ending}`;
    const { call, store, runTurn, queueSessions, connect } = await openTenant(hostId, [hostId]);
    await runTurn("full", hostId, 16_000);
    const channel = await connect(hostId, ["full"]);
    t.after(channel.close);
    await queueSessions(1);
    const [queued] = await store("SELECT session_id AS sessionId, turn_id AS turnId FROM queued_starts");
    const { sessionId, turnId } = queued as { sessionId: string; turnId: string };
    const { subscription } = await planFor(call, sessionId);
    assert.ok(subscription);
    const { subscriptionId } = subscription;

    const cancelledBy = "a person";
    await call(ending, { ...(ending === "cancelTurn" ? { turnId } : { sessionId }), cancelledBy, now: Date.now() });

    const filter = { events: ["SubscriptionEnded"], sessionId, triggerId: null, afterEventId: 0 };
    const { listed } = (await call("listEvents", filter)) as { listed: { page: { events: { reason: string }[] } } };
    assert.deepEqual(
      listed.page.events.map(({ reason }) => reason),
      ["SessionArchived"],
    );
    assert.deepEqual(await call("getSubscription", { subscriptionId }), { subscription: null });
  });
}

const waitingWithPlan = async (tenantId: string, lifetimeMs: number) => {
  const opened = await openTenant(tenantId, [tenantId]);
  const { tenant, call, store, runTurn, stopSession, queueSessions, connect } = opened;
  for (const [id, memoryMib] of [
    ["full", 16_000],
    ["crew", 64],
    ["other", 64],
  ] as const)
    await runTurn(id, tenantId, memoryMib);
  const channel = await connect(tenantId, ["full", "crew", "other"]);
  await queueSessions(1);
  const [queued] = (await store("SELECT session_id AS sessionId FROM queued_starts")) as { sessionId: string }[];
  assert.ok(queued);
  const { sessionId } = queued;
  const { subscription } = await planFor(call, sessionId, { now: await tenant().pass(0), lifetimeMs });
  assert.ok(subscription);
  const { subscriptionId } = subscription;
  return {
    tenant,
    channel,
    failCrew: () =>
      channel.send({
        type: "TurnFailed",
        turnId: "crew",
        reason: "HarnessExited",
        detail: "crew broke",
        failedAt: new Date().toISOString(),
      }),
    stopOther: async () => {
      await stopSession("other");
      await channel.send(boxGone("other"));
    },
    place: async () => {
      await channel.beat({ sessionIds: ["full"], turnIds: ["full"] });
      await stopSession("full");
      await Promise.all([claimOffer(channel), channel.send(boxGone("full"))]);
    },
    read: async () =>
      ((await call("getSubscription", { subscriptionId })) as { subscription: Record<string, unknown> }).subscription,
    turns: async () => ((await call("listTurns", { sessionId, limit: 10 })) as { turns: unknown[] }).turns.length,
  };
};

for (const lost of ["a crew event", "only unrelated events"]) {
  test(`a session placed after the event log lost ${lost} pauses its subscription and gets no turn for it`, async (t) => {
    const id = lost === "a crew event" ? "lost-crew" : "lost-other";
    const { tenant, channel, failCrew, stopOther, place, read, turns } = await waitingWithPlan(id, 30 * 24 * HOUR);
    t.after(channel.close);
    await (lost === "a crew event" ? failCrew() : stopOther());
    await tenant().pass(8 * 24 * HOUR);
    await place();
    const { state, reason } = await read();
    assert.equal(state, "Paused");
    assert.match((reason as { message: string }).message, /crew events may have left the event log unread/);
    assert.equal(await turns(), 1);
  });
}

test("the alarm ends the subscription of a session that is still queued when it expires", async (t) => {
  const { tenant, channel, read } = await waitingWithPlan("expires", HOUR);
  t.after(channel.close);
  await tenant().pass(HOUR);
  await tenant().ring();
  const { state, reason } = await read();
  assert.deepEqual({ state, reason }, { state: "Ended", reason: "Expired" });
});

test("a session placed after its subscription expired but before the alarm gets no turn for it", async (t) => {
  const { tenant, channel, failCrew, place, read, turns } = await waitingWithPlan("expired", HOUR);
  t.after(channel.close);
  await failCrew();
  await tenant().pass(HOUR);
  await place();
  assert.equal(await turns(), 1);
  const { state, reason } = await read();
  assert.deepEqual({ state, reason }, { state: "Ended", reason: "Expired" });
});
