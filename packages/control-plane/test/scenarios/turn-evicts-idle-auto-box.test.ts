import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxDiskLimit, BoxMemoryLimit, GetTurnFailureResultSchema, StartSessionResultSchema } from "@tumpel/schemas";
import { failsSnapshot, SnapshotRequestSchema } from "./harness/snapshot-chunks.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { TENANT_ID, type TurnOffer, World } from "./harness/world.ts";

const BOX = BoxMemoryLimit.DefaultMib;
const DISK = BoxDiskLimit.DefaultMib;

test("a start short of disk snapshots and evicts an idle Auto box whose last snapshot failed", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "full", { usage: { ...DEFAULT_USAGE, diskBudgetMib: DISK } });

  await world.startSession({ prompt: "keep work on the box", tags: [] });
  const idle = host.takeOffer();
  await host.claims(idle);
  await host.completes(idle);
  await failsSnapshot(host, SnapshotRequestSchema.parse(host.take("SnapshotRequest")).snapshotId);
  await failsSnapshot(host, SnapshotRequestSchema.parse(host.take("SnapshotRequest")).snapshotId);
  assert.equal(host.holds("SnapshotRequest"), false);
  assert.equal((await world.session(idle.sessionId)).state, "Idle");
  host.report({ memoryHeldMib: BOX, diskHeldMib: DISK });
  await world.settle();

  const { started } = StartSessionResultSchema.parse(
    await world.tryStartSession({ prompt: "start another session", tags: [] }),
  );
  assert.equal(started.kind, "Started", JSON.stringify(started));
  const { session, turn } = started.started;

  assert.equal((await world.session(idle.sessionId)).state, "Stopping");
  assert.equal(host.holds("SnapshotRequest"), true);
  assert.equal(host.holds("BoxTeardown"), false);
  assert.equal(host.holds("TurnOffer"), false);
  await host.answersSnapshot(idle.sessionId);
  assert.deepEqual(host.take("BoxTeardown"), { type: "BoxTeardown", sessionId: idle.sessionId, boxId: idle.boxId });
  assert.equal(host.holds("TurnOffer"), false);

  await host.dropsIdleBox(idle);
  assert.equal((await world.session(idle.sessionId)).state, "Stopped");
  host.report({ memoryHeldMib: 0, diskHeldMib: 0 });
  await world.settle();

  const offered = host.takeOffer();
  assert.deepEqual([offered.sessionId, offered.turnId], [session.sessionId, turn.turnId]);
});

test("a failed eviction snapshot leaves the box Idle and fails the start on the first heartbeat", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "full", { usage: { ...DEFAULT_USAGE, diskBudgetMib: DISK } });

  await world.startSession({ prompt: "keep work on the box", tags: [] });
  const idle = host.takeOffer();
  await host.claims(idle);
  await host.completes(idle);
  await failsSnapshot(host, SnapshotRequestSchema.parse(host.take("SnapshotRequest")).snapshotId);
  await failsSnapshot(host, SnapshotRequestSchema.parse(host.take("SnapshotRequest")).snapshotId);
  assert.equal(host.holds("SnapshotRequest"), false);
  assert.equal((await world.session(idle.sessionId)).state, "Idle");
  host.report({ memoryHeldMib: BOX, diskHeldMib: DISK });
  await world.settle();

  const { started } = StartSessionResultSchema.parse(
    await world.tryStartSession({ prompt: "start another session", tags: [] }),
  );
  assert.equal(started.kind, "Started", JSON.stringify(started));
  const { turnId } = started.started.turn;
  const eviction = SnapshotRequestSchema.parse(host.take("SnapshotRequest"));
  assert.equal(eviction.sessionId, idle.sessionId);
  await failsSnapshot(host, eviction.snapshotId);

  assert.equal((await world.session(idle.sessionId)).state, "Idle");
  assert.equal((await world.turn(turnId)).state, "Offered");
  await host.beats();

  assert.equal((await world.turn(turnId)).state, "Failed");
  const { failure } = GetTurnFailureResultSchema.parse(
    await world.call("getTurnFailure", { tenantId: TENANT_ID, turnId }),
  );
  assert.equal(failure?.reason, "PoolExhausted");
  assert.equal(
    failure.detail,
    `the idle boxes were asked to make room for this turn, and host full is still short of disk: it gives boxes ${DISK} MiB of disk and its other boxes hold ${DISK} MiB of it, so this turn's box disk of ${DISK} MiB does not fit; send the turn again`,
  );
  assert.equal((await world.session(idle.sessionId)).state, "Idle");
  assert.equal(host.holds("SnapshotRequest"), false);
  assert.equal(host.holds("BoxTeardown"), false);
  assert.equal(host.holds("TurnOffer"), false);
});

test("a turn to a session with no box, on a host whose memory idle Auto boxes of other sessions hold, tears down the oldest of them and is offered", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "full", { usage: { ...DEFAULT_USAGE, memoryBudgetMib: 3 * BOX } });

  const foreman = await world.startSession({ prompt: "plan the epic", tags: [] });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  await host.finishes(foremanTurn);
  await host.dropsIdleBox(foremanTurn);
  assert.equal((await world.session(foreman.sessionId)).state, "Stopped");

  const crews: TurnOffer[] = [];
  for (const prompt of ["oldest crew", "middle crew", "newest crew"]) {
    await world.passes(60_000);
    await world.startSession({ prompt, tags: [] });
    const offer = host.takeOffer();
    await host.claims(offer);
    await host.finishes(offer);
    crews.push(offer);
  }
  const [oldest, middle, newest] = crews;
  if (oldest === undefined || middle === undefined || newest === undefined) throw new Error("three crews started");

  const before = world.tenantRowsWritten();
  const sent = await world.sendTurn(foreman.sessionId, "resume the epic");

  assert.deepEqual(host.take("BoxTeardown"), { type: "BoxTeardown", sessionId: oldest.sessionId, boxId: oldest.boxId });
  assert.equal(host.holds("BoxTeardown"), false);
  assert.equal(host.holds("TurnOffer"), false, "the turn waits until the evicted box is gone");
  assert.deepEqual(
    [
      (await world.session(oldest.sessionId)).state,
      (await world.session(middle.sessionId)).state,
      (await world.session(newest.sessionId)).state,
    ],
    ["Stopping", "Idle", "Idle"],
  );

  await host.dropsIdleBox(oldest);
  assert.equal((await world.session(oldest.sessionId)).state, "Stopped");
  const resumed = host.takeOffer();
  assert.deepEqual([resumed.turnId, resumed.sessionId], [sent.turnId, foreman.sessionId]);
  assert.notEqual(resumed.boxId, foremanTurn.boxId);
  const written = world.tenantRowsWritten() - before;
  assert.ok(written <= 22, `the send, the eviction and the offer wrote ${written} tenant rows, over the bound of 22`);
});

test("a Stopping box the host drops without a BoxGone becomes Stopped on its next heartbeat, and the turn waiting for its room is offered", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "full", { usage: { ...DEFAULT_USAGE, memoryBudgetMib: 3 * BOX } });

  const foreman = await world.startSession({ prompt: "plan the epic", tags: [] });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  await host.finishes(foremanTurn);
  await host.dropsIdleBox(foremanTurn);

  const crews: TurnOffer[] = [];
  for (const prompt of ["oldest crew", "middle crew", "newest crew"]) {
    await world.passes(60_000);
    await world.startSession({ prompt, tags: [] });
    const offer = host.takeOffer();
    await host.claims(offer);
    await host.finishes(offer);
    crews.push(offer);
  }
  const [oldest] = crews;
  if (oldest === undefined) throw new Error("three crews started");

  const sent = await world.sendTurn(foreman.sessionId, "resume the epic");
  assert.deepEqual(host.take("BoxTeardown"), { type: "BoxTeardown", sessionId: oldest.sessionId, boxId: oldest.boxId });
  assert.equal((await world.session(oldest.sessionId)).state, "Stopping");

  await host.beats({ heldSessionIds: host.holding().heldSessionIds.filter((id) => id !== oldest.sessionId) });

  assert.equal((await world.session(oldest.sessionId)).state, "Stopped");
  assert.equal(host.takeOffer().turnId, sent.turnId);
});

test("a turn handed over from an updating host reaches the other host once, whatever that host's heartbeats", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const updating = await world.online(world.owner, "updating");

  await world.startSession({ prompt: "build part one", tags: [] });
  const offer = updating.takeOffer();
  await updating.claims(offer);
  const other = await world.online(world.owner, "other");
  await updating.says({
    type: "TurnFailed",
    turnId: offer.turnId,
    reason: "HostUpdating",
    detail: "the supervisor is updating",
    failedAt: new Date().toISOString(),
  });

  await other.beats();
  await other.beats();

  const offers = other.received("TurnOffer");
  assert.deepEqual(
    offers.map((each) => (each.type === "TurnOffer" ? each.turnId : null)),
    [offer.turnId],
  );
});

test("a folded offer handed over from an updating host drops its fold while it waits for room, folds again when it goes out, and outlives the old host", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const full = await world.online(world.owner, "full", { usage: { ...DEFAULT_USAGE, memoryBudgetMib: BOX } });
  await world.startSession({ prompt: "idle crew", tags: [] });
  const crew = full.takeOffer();
  await full.claims(crew);
  await full.finishes(crew);

  const updating = await world.online(world.owner, "updating");
  const foreman = await world.startSession({ prompt: "plan the epic", tags: [] });
  const first = updating.takeOffer();
  await updating.claims(first);
  const second = await world.sendTurn(foreman.sessionId, "two");
  await world.passes(1);
  const third = await world.sendTurn(foreman.sessionId, "three");
  await world.passes(1);
  const fourth = await world.sendTurn(foreman.sessionId, "four");
  await updating.finishes(first);
  const folded = updating.takeOffer();
  assert.equal(folded.turnId, second.turnId);
  assert.match(folded.prompt, new RegExp(`turn ${third.turnId}:\\nthree`));

  await updating.says({
    type: "TurnFailed",
    turnId: second.turnId,
    reason: "HostUpdating",
    detail: "the supervisor is updating",
    failedAt: new Date().toISOString(),
  });
  assert.deepEqual(full.take("BoxTeardown"), { type: "BoxTeardown", sessionId: crew.sessionId, boxId: crew.boxId });
  assert.equal(full.holds("TurnOffer"), false, "the turn waits until the evicted box is gone");
  const cancelled = await world.call("cancelTurn", {
    tenantId: TENANT_ID,
    turnId: third.turnId,
    cancelledBy: "owner@example.test",
    now: Date.now(),
  });
  assert.equal((cancelled as { cancelled: { kind: string } }).cancelled.kind, "Cancelled");

  await full.dropsIdleBox(crew);
  const moved = full.takeOffer();
  assert.equal(moved.turnId, second.turnId);
  assert.equal(
    moved.prompt,
    `Prompt from a send, turn ${second.turnId}:\ntwo\n\n---\n\nPrompt from a send, turn ${fourth.turnId}:\nfour`,
  );

  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${updating.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200);
  assert.equal((await world.turn(fourth.turnId)).state, "Offered");
  await full.claims(moved);
  const lineSeq = 2;
  await full.writes(moved.turnId, lineSeq, ['{"type":"result","subtype":"success","is_error":false}']);
  await full.says({
    type: "TurnComplete",
    turnId: moved.turnId,
    lastLineSeq: lineSeq,
    completedAt: new Date().toISOString(),
  });
  await full.answersSnapshot(foreman.sessionId);
  assert.equal((await world.turn(second.turnId)).state, "Completed");
  assert.equal((await world.turn(fourth.turnId)).state, "Completed");
});

test("revoking the replacement host before it claims a folded offer fails only that turn, and the released prompts run together on a healthy host", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const updating = await world.online(world.owner, "updating");
  const foreman = await world.startSession({ prompt: "plan the epic", tags: [] });
  const first = updating.takeOffer();
  await updating.claims(first);
  const second = await world.sendTurn(foreman.sessionId, "two");
  await world.passes(1);
  const third = await world.sendTurn(foreman.sessionId, "three");
  await updating.finishes(first);
  assert.equal(updating.takeOffer().turnId, second.turnId);

  const replacement = await world.online(world.owner, "replacement");
  await updating.says({
    type: "TurnFailed",
    turnId: second.turnId,
    reason: "HostUpdating",
    detail: "the supervisor is updating",
    failedAt: new Date().toISOString(),
  });
  const moved = replacement.takeOffer();
  assert.equal(moved.turnId, second.turnId);
  assert.match(moved.prompt, new RegExp(`turn ${third.turnId}:\\nthree`));
  await world.passes(1);
  const later = await world.sendTurn(foreman.sessionId, "four");

  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${replacement.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200);
  const failed = await world.turn(second.turnId);
  assert.deepEqual([failed.state, failed.state === "Failed" ? failed.reason : null], ["Failed", "HostRevoked"]);
  const released = updating.takeOffer();
  assert.equal(released.turnId, third.turnId);
  assert.equal(
    released.prompt,
    `Prompt from a send, turn ${third.turnId}:\nthree\n\n---\n\nPrompt from a send, turn ${later.turnId}:\nfour`,
  );
  assert.equal((await world.turn(later.turnId)).state, "Offered", "the later send rides the healthy host's offer");

  await updating.claims(released);
  await updating.finishes(released);
  assert.equal((await world.turn(third.turnId)).state, "Completed");
  assert.equal((await world.turn(later.turnId)).state, "Completed");
});

test("a claimed folded turn handed over before it wrote a line reaches the other host with its folded prompt", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const updating = await world.online(world.owner, "updating");
  const foreman = await world.startSession({ prompt: "plan the epic", tags: [] });
  const first = updating.takeOffer();
  await updating.claims(first);
  const second = await world.sendTurn(foreman.sessionId, "two");
  await world.passes(1);
  const third = await world.sendTurn(foreman.sessionId, "three");
  await updating.finishes(first);
  const folded = updating.takeOffer();
  assert.equal(folded.turnId, second.turnId);
  await updating.claims(folded);

  const other = await world.online(world.owner, "other");
  await updating.says({
    type: "TurnFailed",
    turnId: second.turnId,
    reason: "HostUpdating",
    detail: "the supervisor is updating",
    failedAt: new Date().toISOString(),
  });
  const moved = other.takeOffer();
  assert.equal(moved.turnId, second.turnId);
  assert.equal(
    moved.prompt,
    `Prompt from a send, turn ${second.turnId}:\ntwo\n\n---\n\nPrompt from a send, turn ${third.turnId}:\nthree`,
  );
  assert.equal((await world.turn(third.turnId)).state, "Offered");
});
