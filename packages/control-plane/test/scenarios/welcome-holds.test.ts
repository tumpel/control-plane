import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxMemoryLimit, CloseCode, HostFrameSchema, SnapshotSchema } from "@tumpel/schemas";
import { CHANNEL_PROTOCOL_NEWEST } from "../../src/channel/protocol.ts";
import { listItems } from "../listed.ts";
import { flight } from "./harness/runtime.ts";
import { failsSnapshot } from "./harness/snapshots.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { type Host, TENANT_ID, type TurnOffer, World } from "./harness/world.ts";

const reasonOf = (turn: { state: string; reason?: string }): string | null =>
  turn.state === "Failed" ? (turn.reason ?? null) : null;

type Held = { host: Host; warm: TurnOffer; running: TurnOffer };

const holdingTwo = async (world: World, protocolVersion: number): Promise<Held> => {
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "host-1", { protocolVersion });
  host.quiet();
  await world.startSession({ prompt: "finish and stay warm", tags: [], boxRetention: "Warm" });
  const warm = host.takeOffer();
  await host.claims(warm);
  await host.completes(warm);
  await host.answersSnapshot(warm.sessionId);
  await world.startSession({ prompt: "keep running", tags: [] });
  const running = host.takeOffer();
  await host.claims(running);
  return { host, warm, running };
};

test(`a channel ${CHANNEL_PROTOCOL_NEWEST} host that reconnects is welcomed with its warm box and its running turn, and none fails at Hello`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, warm, running } = await holdingTwo(world, CHANNEL_PROTOCOL_NEWEST);

  const back = await world.reconnect(host, { carried: { ...host.carried(), turns: [] } });
  await world.settle();
  back.quiet();

  const holds = back.holdsWelcomed() ?? assert.fail("the Welcome carries no holds");
  assert.deepEqual(
    holds.map(({ turn, ...hold }) => ({ ...hold, turnId: turn?.turnId, cancelPending: turn?.cancelPending })),
    [
      {
        sessionId: warm.sessionId,
        boxId: warm.boxId,
        boxRetention: "Warm",
        idleSeconds: warm.idleSeconds,
        snapshotCurrent: true,
        turnId: undefined,
        cancelPending: undefined,
      },
      {
        sessionId: running.sessionId,
        boxId: running.boxId,
        boxRetention: "Warm",
        idleSeconds: running.idleSeconds,
        snapshotCurrent: false,
        turnId: running.turnId,
        cancelPending: false,
      },
    ].toSorted((a, b) => a.sessionId.localeCompare(b.sessionId)),
  );
  const deadline = holds.find((hold) => hold.turn !== undefined)?.turn?.deadline ?? assert.fail("no running hold");
  assert.ok(Date.parse(deadline) > Date.now(), `the deadline ${deadline} is in the future`);
  assert.equal((await world.turn(running.turnId)).state, "Running");
});

const EXITED = '{"type":"result","subtype":"error_during_execution","is_error":false}';

for (const { when, queued, snapshotFails } of [
  { when: "pending", queued: false, snapshotFails: false },
  { when: "failed", queued: false, snapshotFails: true },
  { when: "pending, and it was queued at the created_at of the turn before it", queued: true, snapshotFails: false },
]) {
  test(`a Welcome holds a box as not current while the snapshot of its failed latest turn is ${when}`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    await world.holdsAgentCredentials();
    const host = await world.online(world.owner, "host-1", { oversubscribed: true });
    host.quiet();
    const session = await world.startSession({ prompt: "finish and take a snapshot", tags: [], boxRetention: "Auto" });
    const first = host.takeOffer();
    await host.claims(first);
    if (queued) await world.sendTurn(session.sessionId, "change the box and exit");
    await host.completes(first);
    await world.settle();
    await host.answersSnapshot(session.sessionId);
    if (!queued) {
      await world.tick(1_000);
      await world.sendTurn(session.sessionId, "change the box and exit");
    }
    const failed = host.takeOffer();
    const createdAt = (turnId: string): unknown =>
      world.tenantSql().exec("SELECT created_at FROM turns WHERE turn_id = ?", turnId).one().created_at;
    assert.equal(createdAt(failed.turnId) === createdAt(first.turnId), queued);
    await host.claims(failed);
    await host.completes(failed, EXITED);
    assert.equal(reasonOf(await world.turn(failed.turnId)), "HarnessExitedWithoutResult");
    const { snapshotId } = await host.next("SnapshotRequest");
    if (snapshotFails) {
      await failsSnapshot(host, snapshotId);
      const read = await world.fetch(world.owner, "GET", `/v1/snapshots/${snapshotId}`);
      const snapshot = SnapshotSchema.parse(await read.json());
      assert.deepEqual([snapshot.turnId, snapshot.outcome.state], [failed.turnId, "Failed"]);
    }
    await host.closesSocket();
    await world.tick(1_000);

    const back = await world.reconnect(host);
    await world.settle();
    back.quiet();
    const hold = back.holdsWelcomed()?.find((each) => each.sessionId === session.sessionId);
    assert.equal(hold?.snapshotCurrent, false);
    if (snapshotFails) return;

    await back.answersSnapshot(session.sessionId);
    await back.closesSocket();
    await world.tick(1_000);
    const again = await world.reconnect(back);
    await world.settle();
    again.quiet();
    assert.equal(again.holdsWelcomed()?.find((each) => each.sessionId === session.sessionId)?.snapshotCurrent, true);
  });
}

test(`the first heartbeat after a channel ${CHANNEL_PROTOCOL_NEWEST} Welcome fails a turn whose box it leaves out BoxLost`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, warm, running } = await holdingTwo(world, CHANNEL_PROTOCOL_NEWEST);
  const back = await world.reconnect(host, { carried: { ...host.carried(), turns: [] } });
  await world.settle();
  back.quiet();

  await back.beats({ heldTurnIds: [], heldSessionIds: [warm.sessionId] });

  assert.equal(reasonOf(await world.turn(running.turnId)), "BoxLost");
  assert.equal((await world.turn(warm.turnId)).state, "Completed");
});

test(`the first heartbeat after a channel ${CHANNEL_PROTOCOL_NEWEST} Welcome fails a turn it leaves out HostDropped when it names the box`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, warm, running } = await holdingTwo(world, CHANNEL_PROTOCOL_NEWEST);
  const back = await world.reconnect(host, { carried: { ...host.carried(), turns: [] } });
  await world.settle();
  back.quiet();

  await back.beats({ heldTurnIds: [], heldSessionIds: [warm.sessionId, running.sessionId] });

  assert.equal(reasonOf(await world.turn(running.turnId)), "HostDropped");
});

test(`a heartbeat queued on the replaced connection leaves the first heartbeat of the new channel ${CHANNEL_PROTOCOL_NEWEST} connection to judge`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, warm, running } = await holdingTwo(world, CHANNEL_PROTOCOL_NEWEST);
  const staleBeat = {
    type: "Heartbeat",
    sentAt: new Date().toISOString(),
    usage: DEFAULT_USAGE,
    diskAvailableMib: 500_000,
    diskFloorMib: 16_384,
    heldTurnIds: [warm.turnId, running.turnId],
    heldSessionIds: [warm.sessionId, running.sessionId],
    heldClaudeSetupIds: [],
    ack: host.carried().received,
    telemetry: { instruments: [], samples: [], turns: [] },
  };
  const back = await world.reconnect(host, {
    carried: { ...host.carried(), turns: [] },
    afterHello: () => host.raw(staleBeat),
  });
  back.quiet();
  await world.settle();

  await back.beats({ heldTurnIds: [], heldSessionIds: [warm.sessionId] });

  assert.equal(reasonOf(await world.turn(running.turnId)), "BoxLost");
});

test(`a channel ${CHANNEL_PROTOCOL_NEWEST} Welcome names a cancelled turn the host has not answered as a pending cancel`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, running } = await holdingTwo(world, CHANNEL_PROTOCOL_NEWEST);
  await world.call("stopSession", {
    tenantId: TENANT_ID,
    sessionId: running.sessionId,
    cancelledBy: "person",
    now: Date.now(),
  });
  await host.beats();

  const back = await world.reconnect(host, { carried: { ...host.carried(), turns: [] } });
  await world.settle();
  back.quiet();

  const hold = back.holdsWelcomed()?.find(({ sessionId }) => sessionId === running.sessionId);
  assert.equal(hold?.turn?.turnId, running.turnId);
  assert.equal(hold?.turn?.cancelPending, true);
});

test("Welcome sends each unanswered snapshot request, cancel and teardown once", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, warm, running } = await holdingTwo(world, CHANNEL_PROTOCOL_NEWEST);
  for (const offer of [running, warm]) {
    await world.call("stopSession", {
      tenantId: TENANT_ID,
      sessionId: offer.sessionId,
      cancelledBy: "person",
      now: Date.now(),
    });
  }
  const snapshot = await host.next("SnapshotRequest");
  const cancel = await host.next("TurnCancel");
  const teardown = await host.next("BoxTeardown");
  assert.equal(snapshot.boxId, running.boxId);
  assert.equal(cancel.turnId, running.turnId);
  assert.equal(teardown.boxId, warm.boxId);

  const carried = host.carried();
  const unread = { ...carried, received: carried.received - 3 };
  let replayed = host;
  for (let reconnect = 0; reconnect < 5; reconnect++) {
    replayed = await world.reconnect(replayed, { carried: unread });
    await world.settle();
    replayed.quiet();
    const orders = sinceWelcome(replayed).flatMap((frame) =>
      frame.type === "Frame" && ["SnapshotRequest", "TurnCancel", "BoxTeardown"].includes(frame.message.type)
        ? [[frame.seq, frame.message]]
        : [],
    );
    assert.deepEqual(orders, [
      [unread.received + 1, snapshot],
      [unread.received + 2, cancel],
      [unread.received + 3, teardown],
    ]);
    assert.equal(world.hostStorage(host.hostId).sql.exec("SELECT sent FROM ledger").one().sent, carried.received);
    for (const order of [cancel, snapshot, teardown]) replayed.take(order.type);
  }

  const back = await world.reconnect(replayed);
  back.quiet();
  await world.settle();
  const reissued = sinceWelcome(back).filter((frame) => frame.type === "Frame");
  assert.deepEqual(
    reissued.map(({ seq }) => seq),
    [carried.received + 1, carried.received + 2, carried.received + 3],
  );
  for (const order of [cancel, snapshot, teardown]) assert.deepEqual(back.received(order.type), [order]);

  await back.says({ type: "BoxGone", sessionId: running.sessionId, boxId: running.boxId });
  assert.equal((await world.session(running.sessionId)).state, "Stopped");
  assert.equal(reasonOf(await world.turn(running.turnId)), "Cancelled");
  const failure = world
    .tenantSql()
    .exec("SELECT reason FROM snapshot_failures WHERE snapshot_id = ?", snapshot.snapshotId);
  assert.equal(failure.one().reason, "BoxNotFound");
});

test("a Hello rejects a missing, invalid or regressed receive cursor", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host } = await holdingTwo(world, CHANNEL_PROTOCOL_NEWEST);
  await host.beats();
  const { received } = host.carried();
  for (const helloReceived of [null, -1, received + 1, received - 1]) {
    const refused = await world.reconnect(host, { helloReceived });
    assert.equal((await refused.closed()).code, CloseCode.ProtocolError);
    assert.equal(refused.isWelcomed(), false);
  }
  const back = await world.reconnect(host);
  await world.settle();
  assert.equal(back.isWelcomed(), true);
  assert.equal(back.carried().received, received);
});

test("an Off box stops after its host reconnects with SnapshotDone unacked", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", {
    oversubscribed: true,
    boxCapacity: 1,
    usage: { ...DEFAULT_USAGE, memoryBudgetMib: BoxMemoryLimit.DefaultMib },
  });
  host.quiet();
  const session = await world.startSession({ prompt: "finish and release this box", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  await world.call("stopSession", {
    tenantId: TENANT_ID,
    sessionId: session.sessionId,
    cancelledBy: null,
    now: Date.now(),
  });
  const [original] = snapshotFrames(host);
  assert.ok(original);
  const raw = host.raw.bind(host);
  t.mock.method(host, "raw", (envelope: unknown) => {
    const frame = HostFrameSchema.safeParse(envelope);
    if (!frame.success || frame.data.message.type !== "SnapshotDone") raw(envelope);
  });
  await host.answersSnapshot(session.sessionId);
  const { received, sent } = host.carried();
  assert.deepEqual(host.unackedSeqs(), [sent]);
  assert.equal((await world.turn(offer.turnId)).state, "Running");
  await host.closesSocket();
  await world.tick(1_000);

  const back = await world.reconnect(host);
  await world.settle();
  back.quiet();
  assert.deepEqual(
    snapshotFrames(back).map(({ seq, message }) => [seq, message]),
    [[received + 1, original.message]],
  );
  const teardown = await back.next("BoxTeardown");
  assert.equal(teardown.boxId, offer.boxId);
  assert.deepEqual(back.unackedSeqs(), []);
  assert.equal((await world.turn(offer.turnId)).state, "Completed");
  const snapshots = await world.fetch(world.owner, "GET", `/v1/sessions/${session.sessionId}/snapshots`);
  assert.equal(listItems(SnapshotSchema).parse(await snapshots.json()).length, 1);
  await back.says({ type: "BoxGone", sessionId: session.sessionId, boxId: teardown.boxId });
  assert.equal((await world.session(session.sessionId)).state, "Stopped");
  const next = await world.startSession({ prompt: "use the released capacity", tags: [] });
  assert.equal((await back.next("TurnOffer")).sessionId, next.sessionId);
});

test("Welcome reissues a received but unanswered Auto snapshot with its original upload window", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  host.quiet();
  const session = await world.startSession({ prompt: "finish and take a snapshot", tags: [], boxRetention: "Auto" });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  const snapshot = await host.next("SnapshotRequest");
  const [original] = snapshotFrames(host);
  assert.ok(original);
  const carried = host.carried();
  assert.equal(carried.received, original.seq);
  assert.deepEqual(carried.turns, []);
  await host.closesSocket();
  await world.tick(1_000);

  const back = await world.reconnect(host);
  back.quiet();
  await world.settle();
  assert.deepEqual(
    snapshotFrames(back).map(({ seq, message }) => [seq, message]),
    [[original.seq + 1, snapshot]],
  );
  await back.answersSnapshot(session.sessionId);
  const snapshots = await world.fetch(world.owner, "GET", `/v1/sessions/${session.sessionId}/snapshots`);
  assert.deepEqual(
    listItems(SnapshotSchema)
      .parse(await snapshots.json())
      .map(({ snapshotId }) => snapshotId),
    [snapshot.snapshotId],
  );
  assert.equal((await world.turn(offer.turnId)).state, "Completed");
  assert.equal(
    world.tenantSql().exec("SELECT count(*) AS running FROM turns WHERE state = 'Running'").one().running,
    0,
  );
});

test("unsolicited BoxGone after Welcome releases an idle box and fails a running turn", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, warm, running } = await holdingTwo(world, CHANNEL_PROTOCOL_NEWEST);
  const back = await world.reconnect(host);
  await world.settle();
  back.quiet();
  assert.equal(back.holdsWelcomed()?.length, 2);

  await back.says({ type: "BoxGone", sessionId: warm.sessionId, boxId: warm.boxId });
  await back.says({ type: "BoxGone", sessionId: running.sessionId, boxId: running.boxId });
  assert.equal((await world.session(warm.sessionId)).state, "Stopped");
  assert.equal((await world.turn(warm.turnId)).state, "Completed");
  assert.equal((await world.session(running.sessionId)).state, "Stopped");
  assert.equal(reasonOf(await world.turn(running.turnId)), "BoxLost");
});

test("a reconnect during the first snapshot send sequences the snapshot and cancel once", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, running } = await holdingTwo(world, CHANNEL_PROTOCOL_NEWEST);
  const channel = world.hostChannel(host.hostId);
  const send = channel.send.bind(channel);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.mock.method(channel, "send", async (message: Parameters<typeof send>[0]) => {
    if (message.type === "SnapshotRequest") {
      reached.resolve();
      await release.promise;
    }
    return send(message);
  });

  const stopping = world.call("stopSession", {
    tenantId: TENANT_ID,
    sessionId: running.sessionId,
    cancelledBy: "person",
    now: Date.now(),
  });
  await Promise.race([reached.promise, stopping]);
  const back = await world
    .reconnect(host)
    .then(async (reconnected) => {
      reconnected.quiet();
      await reconnected.next("SnapshotRequest");
      return reconnected;
    })
    .finally(release.resolve);
  await stopping;
  await world.settle();
  assert.equal(snapshotFrames(back).length, 1);
  assert.equal(world.hostStorage(host.hostId).sql.exec("SELECT sent FROM ledger").one().sent, back.carried().received);
  assert.deepEqual(back.received("TurnCancel"), [{ type: "TurnCancel", turnId: running.turnId }]);
});

test("orders stored before Welcome replay once even when the warm session is stopped twice", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, warm, running } = await holdingTwo(world, CHANNEL_PROTOCOL_NEWEST);
  await host.beats();
  const { received } = host.carried();
  await host.closesSocket();
  for (const { sessionId } of [running, warm, warm]) {
    await world.call("stopSession", {
      tenantId: TENANT_ID,
      sessionId,
      cancelledBy: "person",
      now: Date.now(),
    });
  }
  assert.equal(world.hostStorage(host.hostId).sql.exec("SELECT sent FROM ledger").one().sent, received + 3);

  const back = await world.reconnect(host);
  back.quiet();
  await world.settle();
  assert.deepEqual(
    sinceWelcome(back)
      .filter((frame) => frame.type === "Frame")
      .map(({ seq, message }) => [seq, message.type]),
    [
      [received + 1, "SnapshotRequest"],
      [received + 2, "TurnCancel"],
      [received + 3, "BoxTeardown"],
    ],
  );
});

test("BoxGone before a replayed cold offer is claimed leaves its claim dispatchable", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  host.quiet();
  await world.startSession({ prompt: "run after reconnect", tags: [] });
  const old = host.takeOffer();
  const gone = { type: "BoxGone", sessionId: old.sessionId, boxId: old.boxId };
  const carried = host.carried();
  const back = await world.reconnect(host, {
    carried: { ...carried, received: carried.received - 1, held: [], turns: [] },
    resend: [gone],
  });
  back.quiet();
  const replayed = await back.next("TurnOffer");
  assert.equal(replayed.turnId, old.turnId);
  assert.equal(replayed.boxId, old.boxId);
  await back.claims(replayed);
  assert.equal((await world.turn(old.turnId)).state, "Running");
  await back.finishes(replayed);
  assert.equal((await world.turn(old.turnId)).state, "Completed");
});

test("BoxGone before a warm follow-up is claimed offers it again from the session snapshot", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  host.quiet();
  const session = await world.startSession({ prompt: "leave a warm box", tags: [], boxRetention: "Warm" });
  const first = host.takeOffer();
  await host.claims(first);
  await host.completes(first);
  const [snapshot] = snapshotFrames(host);
  assert.ok(snapshot?.message.type === "SnapshotRequest");
  await host.answersSnapshot(session.sessionId);
  assert.equal((await world.session(session.sessionId)).state, "Idle");

  const { turnId } = await world.sendTurn(session.sessionId, "continue after the box is gone");
  const warm = await host.next("TurnOffer");
  assert.equal(warm.turnId, turnId);
  assert.equal(warm.boxId, first.boxId);
  await host.says({ type: "BoxGone", sessionId: session.sessionId, boxId: warm.boxId });
  assert.equal((await world.turn(turnId)).state, "Offered");

  const restored = await host.next("TurnOffer");
  assert.equal(restored.turnId, turnId);
  assert.notEqual(restored.boxId, warm.boxId);
  assert.deepEqual(
    restored.snapshots.map(({ snapshotId }) => snapshotId),
    [snapshot.message.snapshotId],
  );
  await host.claims(restored);
  assert.equal((await world.turn(turnId)).state, "Running");

  host.send({ type: "TurnClaim", turnId, boxId: warm.boxId });
  assert.deepEqual(await host.next("TurnWithdrawn"), { type: "TurnWithdrawn", turnId });
  await host.finishes(restored);
  assert.equal((await world.turn(turnId)).state, "Completed");
  assert.equal(host.holds("TurnOffer"), false);
});

test("a stop across Welcome waits for its snapshot and then sends its teardown", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, running } = await holdingTwo(world, CHANNEL_PROTOCOL_NEWEST);
  await world.call("stopSession", {
    tenantId: TENANT_ID,
    sessionId: running.sessionId,
    cancelledBy: "person",
    now: Date.now(),
  });
  const snapshot = await host.next("SnapshotRequest");
  await host.beats();
  const back = await world.reconnect(host);
  back.quiet();
  await world.settle();
  assert.deepEqual(back.received("SnapshotRequest"), [snapshot]);
  assert.equal(back.holds("BoxTeardown"), false);
  await back.answersSnapshot(running.sessionId);
  const teardown = await back.next("BoxTeardown");
  assert.equal(teardown.boxId, running.boxId);
  await back.beats();

  const again = await world.reconnect(back);
  again.quiet();
  await world.settle();
  assert.deepEqual(again.received("BoxTeardown"), [teardown]);
  assert.equal(again.holds("SnapshotRequest"), false);
});

test(`a later heartbeat on channel ${CHANNEL_PROTOCOL_NEWEST} fails a turn it leaves out HostDropped, box or not`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, warm, running } = await holdingTwo(world, CHANNEL_PROTOCOL_NEWEST);
  const back = await world.reconnect(host, { carried: { ...host.carried(), turns: [] } });
  await world.settle();
  back.quiet();
  await back.beats({ heldTurnIds: [running.turnId], heldSessionIds: [warm.sessionId, running.sessionId] });

  await back.beats({ heldTurnIds: [], heldSessionIds: [warm.sessionId] });

  assert.equal(reasonOf(await world.turn(running.turnId)), "HostDropped");
});

const sinceWelcome = (host: Host) => host.envelopes.slice(host.envelopes.findIndex(({ type }) => type === "Welcome"));
const snapshotFrames = (host: Host) =>
  sinceWelcome(host)
    .filter((frame) => frame.type === "Frame")
    .filter((frame) => frame.message.type === "SnapshotRequest");

test(`a channel ${CHANNEL_PROTOCOL_NEWEST} host gets a frame sent while its replay is prepared right after the replay, without a gap`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  host.quiet();
  await world.startSession({ prompt: "keep running", tags: [] });
  const running = host.takeOffer();
  await host.claims(running);
  await world.startSession({ prompt: "wait unacknowledged", tags: [] });
  const waiting = host.takeOffer();
  const sent = () => Number(world.hostStorage(host.hostId).sql.exec("SELECT sent FROM ledger").one().sent);
  const replayedThrough = sent();
  const held = world.holdTenantCall("prepareOffer");
  const stopped = held.reached.then(async () => {
    const stopping = world.call("stopSession", {
      tenantId: TENANT_ID,
      sessionId: running.sessionId,
      cancelledBy: "person",
      now: Date.now(),
    });
    while (sent() === replayedThrough) await new Promise((resolve) => setImmediate(resolve));
    held.release();
    await stopping;
  });
  let seenByOld = -1;
  const back = await world.reconnect(host, {
    carried: { ...host.carried(), received: replayedThrough - 2 },
    afterHello: () => (seenByOld = host.envelopes.length),
  });
  back.quiet();
  await stopped;
  await world.settle();

  assert.equal(host.envelopes.length, seenByOld);
  assert.equal(host.closure()?.code, CloseCode.Replaced);
  const frames = sinceWelcome(back).flatMap((envelope) => (envelope.type === "Frame" ? [envelope] : []));
  assert.deepEqual(
    frames.map(({ seq, message }) => [seq, message.type, "turnId" in message ? message.turnId : null]),
    [
      [replayedThrough - 1, "TurnClaimed", running.turnId],
      [replayedThrough, "TurnOffer", waiting.turnId],
      [replayedThrough + 1, "SnapshotRequest", running.turnId],
      [replayedThrough + 2, "TurnCancel", running.turnId],
    ],
  );
});

test("a replayed offer whose preparation fails its turn welcomes the host, then withdraws it and offers the queued turn", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  host.quiet();
  const session = await world.startSession({ prompt: "wait unacknowledged", tags: [] });
  const refused = host.takeOffer();
  const queued = await world.sendTurn(session.sessionId, "run after the refusal");
  const { persona_id: personaId } = world
    .tenantSql()
    .exec("SELECT persona_id FROM sessions WHERE session_id = ?", session.sessionId)
    .one();
  const pin = (persona: unknown) =>
    world.tenantSql().exec("UPDATE sessions SET persona_id = ? WHERE session_id = ?", persona, session.sessionId);
  const replay = world.holdTenantCall("prepareOffer");
  const offered = replay.reached.then(async () => {
    pin("persona-gone");
    const successor = world.holdTenantCall("prepareOffer");
    replay.release();
    await successor.reached;
    pin(personaId);
    successor.release();
  });

  const back = await world.reconnect(host, { helloReceived: host.carried().received - 1 });
  back.quiet();
  await offered;
  await world.settle();

  const frames = () => sinceWelcome(back).flatMap((envelope) => (envelope.type === "Frame" ? [envelope] : []));
  assert.equal(sinceWelcome(back)[0]?.type, "Welcome");
  assert.deepEqual(
    frames().map(({ message }) => [message.type, "turnId" in message ? message.turnId : null]),
    [
      ["TurnWithdrawn", refused.turnId],
      ["TurnOffer", queued.turnId],
    ],
  );
  assert.equal(reasonOf(await world.turn(refused.turnId)), "CredentialRefused");

  const last = frames().at(-1)?.seq ?? assert.fail("no frame reached the host after Welcome");
  await world.call("stopSession", {
    tenantId: TENANT_ID,
    sessionId: session.sessionId,
    cancelledBy: "person",
    now: Date.now(),
  });
  await world.settle();
  assert.equal(frames().find(({ seq }) => seq > last)?.seq, last + 1);
});

test(`a release announced while a channel ${CHANNEL_PROTOCOL_NEWEST} host waits for Welcome does not reach it before Welcome`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  host.quiet();
  const held = world.holdTenantCall("hostHello");
  const announced = held.reached.then(() => {
    world.hostChannel(host.hostId).releasePublished("9.9.9");
    held.release();
  });
  const back = await world.reconnect(host);
  back.quiet();
  await announced;
  await world.settle();

  assert.deepEqual(
    back.envelopes.map(({ type }) => type),
    ["Challenge", "Welcome"],
  );
  assert.equal(back.closure(), null);
});

test(`a channel ${CHANNEL_PROTOCOL_NEWEST} Hello whose tenant call fails leaves its socket without Welcome until a new Hello replaces it`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  host.quiet();
  const held = world.holdTenantCall("hostHello");
  const lost = held.reached.then(() => held.fail(new Error("the tenant call was lost on the network")));
  const stale = await world.reconnect(host);
  stale.quiet();
  await lost;
  await world.settle();
  assert.deepEqual(flight.faults.splice(0).map(String), ["Error: the tenant call was lost on the network"]);

  const back = await world.reconnect(stale);
  back.quiet();
  await world.settle();

  assert.deepEqual(
    stale.envelopes.map(({ type }) => type),
    ["Challenge"],
  );
  assert.equal(stale.closure()?.code, CloseCode.Replaced);
  assert.equal(sinceWelcome(back)[0]?.type, "Welcome");
});

test(`only the host that runs a cancelled turn clears its pending cancel in channel ${CHANNEL_PROTOCOL_NEWEST} holds`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, running } = await holdingTwo(world, CHANNEL_PROTOCOL_NEWEST);
  const other = await world.online(world.owner, "host-2", { oversubscribed: true });
  other.quiet();
  await world.call("stopSession", {
    tenantId: TENANT_ID,
    sessionId: running.sessionId,
    cancelledBy: "person",
    now: Date.now(),
  });

  await assert.rejects(
    other.says({
      type: "TurnFailed",
      turnId: running.turnId,
      reason: "Cancelled",
      detail: "cancelled",
      failedAt: new Date().toISOString(),
    }),
    /refused TurnFailed/,
  );
  await assert.rejects(
    other.says({ type: "BoxGone", sessionId: running.sessionId, boxId: running.boxId }),
    /refused BoxGone/,
  );
  const once = await world.reconnect(host);
  await world.settle();
  once.quiet();
  assert.deepEqual(once.holdsWelcomed()?.find(({ sessionId }) => sessionId === running.sessionId)?.turn, {
    turnId: running.turnId,
    deadline: once.holdsWelcomed()?.find(({ sessionId }) => sessionId === running.sessionId)?.turn?.deadline,
    cancelPending: true,
  });

  await once.says({
    type: "TurnFailed",
    turnId: running.turnId,
    reason: "Cancelled",
    detail: "cancelled",
    failedAt: new Date().toISOString(),
  });
  const twice = await world.reconnect(once);
  twice.quiet();

  assert.equal(twice.holdsWelcomed()?.find(({ sessionId }) => sessionId === running.sessionId)?.turn, undefined);
});

test("a socket opened before replayedThrough existed still gets the next frame live", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "host-1");
  host.quiet();
  await world.startSession({ prompt: "finish", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  const [socket] = world.hostChannelSockets(host.hostId).filter(({ readyState }) => readyState === 1);
  const attachment = socket?.deserializeAttachment() as { connection: { replayedThrough?: number } };
  delete attachment.connection.replayedThrough;
  socket?.serializeAttachment(attachment);
  const sent = Number(world.hostStorage(host.hostId).sql.exec("SELECT sent FROM ledger").one().sent);

  await host.completes(offer);

  const request = host.envelopes.findLast(
    (envelope) => envelope.type === "Frame" && envelope.message.type === "SnapshotRequest",
  );
  assert.equal(request?.type === "Frame" ? request.seq : null, sent + 1);
});

test("a Welcome whose replay fails records one fault and leaves no rejection unhandled", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", record);
  t.after(() => process.off("unhandledRejection", record));
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "host-1", { oversubscribed: true });
  host.quiet();
  await world.startSession({ prompt: "wait unacknowledged", tags: [] });
  host.takeOffer();
  const replay = world.holdTenantCall("prepareOffer");
  const lost = replay.reached.then(() => {
    replay.fail(new Error("the replay's tenant call was lost"));
  });

  const back = await world.reconnect(host, { helloReceived: host.carried().received - 1 });
  back.quiet();
  await lost;
  await world.settle();

  assert.deepEqual(flight.faults.splice(0).map(String), ["Error: the replay's tenant call was lost"]);
  assert.deepEqual(unhandled, []);
});
