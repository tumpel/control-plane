import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxDiskLimit, BoxMemoryLimit, EventPageSchema, StartSessionResultSchema } from "@tumpel/schemas";
import { GOAL_FOLDS, GOAL_TURN_CAP } from "../../src/harness-catalog.ts";
import { failsSnapshot, SnapshotRequestSchema } from "./harness/snapshots.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { type TurnOffer, World } from "./harness/world.ts";

const BOX = BoxMemoryLimit.DefaultMib;
const DISK = BoxDiskLimit.DefaultMib;
const MIB = 1024 ** 2;
const IDLE_SECONDS = 300;
const SUSPENDED_SECONDS = 300;

test("a start short of disk tears down the host's retained disk and is offered once the host deletes it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "full", { usage: { ...DEFAULT_USAGE, diskBudgetMib: DISK } });

  await world.startSession({ prompt: "keep work on the box", tags: [] });
  const retained = host.takeOffer();
  await host.claims(retained);
  await host.finishes(retained);
  await world.tick(IDLE_SECONDS * 1000);
  assert.ok(await world.alarmStep());
  assert.deepEqual(await host.next("BoxSuspend"), {
    type: "BoxSuspend",
    sessionId: retained.sessionId,
    boxId: retained.boxId,
  });
  await host.says({
    type: "BoxSuspended",
    sessionId: retained.sessionId,
    boxId: retained.boxId,
    diskBytes: DISK * MIB,
  });
  assert.equal((await world.session(retained.sessionId)).state, "Suspended");
  host.report({ memoryHeldMib: 0, diskHeldMib: 0, suspendedDiskMib: DISK });
  await world.settle();

  const { started } = StartSessionResultSchema.parse(
    await world.tryStartSession({ prompt: "start another session", tags: [] }),
  );
  assert.equal(started.kind, "Started", JSON.stringify(started));
  const { session, turn } = started.started;

  assert.equal((await world.session(retained.sessionId)).state, "Stopping");
  assert.deepEqual(host.take("BoxTeardown"), {
    type: "BoxTeardown",
    sessionId: retained.sessionId,
    boxId: retained.boxId,
  });
  assert.equal(host.holds("TurnOffer"), false);

  await host.dropsIdleBox(retained);
  assert.equal((await world.session(retained.sessionId)).state, "Stopped");
  host.report({ suspendedDiskMib: 0 });
  await world.settle();

  const offered = host.takeOffer();
  assert.deepEqual([offered.sessionId, offered.turnId], [session.sessionId, turn.turnId]);
});

test("a start before the host reports a suspended box counts its disk once and is offered beside it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "full", { usage: { ...DEFAULT_USAGE, diskBudgetMib: 2 * DISK } });

  await world.startSession({ prompt: "keep work on the box", tags: [] });
  const retained = host.takeOffer();
  await host.claims(retained);
  await host.finishes(retained);
  host.report({ diskHeldMib: DISK });
  await world.settle();
  await world.tick(IDLE_SECONDS * 1000);
  assert.ok(await world.alarmStep());
  const box = { sessionId: retained.sessionId, boxId: retained.boxId };
  assert.deepEqual(await host.next("BoxSuspend"), { type: "BoxSuspend", ...box });
  await host.says({ type: "BoxSuspended", ...box, diskBytes: DISK * MIB });

  const { started } = StartSessionResultSchema.parse(
    await world.tryStartSession({ prompt: "start another session", tags: [] }),
  );
  assert.equal(started.kind, "Started", JSON.stringify(started));
  const { turn } = started.started;
  assert.equal(host.holds("BoxTeardown"), false);
  assert.equal(host.takeOffer().turnId, turn.turnId);
  assert.equal((await world.session(retained.sessionId)).state, "Suspended");
});

test("a start short of disk while the lifecycle tears down the host's retained disk waits on that teardown and is offered once the host deletes it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "full", { usage: { ...DEFAULT_USAGE, diskBudgetMib: DISK } });

  await world.startSession({ prompt: "keep work on the box", tags: [] });
  const retained = host.takeOffer();
  await host.claims(retained);
  await host.finishes(retained);
  await world.tick(IDLE_SECONDS * 1000);
  assert.ok(await world.alarmStep());
  const box = { sessionId: retained.sessionId, boxId: retained.boxId };
  assert.deepEqual(await host.next("BoxSuspend"), { type: "BoxSuspend", ...box });
  await host.says({ type: "BoxSuspended", ...box, diskBytes: DISK * MIB });
  host.report({ memoryHeldMib: 0, diskHeldMib: 0, suspendedDiskMib: DISK });
  await world.settle();
  await world.tick(SUSPENDED_SECONDS * 1000);
  assert.ok(await world.alarmStep());
  assert.deepEqual(await host.next("BoxTeardown"), { type: "BoxTeardown", ...box });
  await host.beats();

  const { started } = StartSessionResultSchema.parse(
    await world.tryStartSession({ prompt: "start another session", tags: [] }),
  );
  assert.equal(started.kind, "Started", JSON.stringify(started));
  const { session, turn } = started.started;
  assert.equal(host.holds("BoxTeardown"), false);
  assert.equal(host.holds("TurnOffer"), false);

  await host.dropsIdleBox(retained);
  assert.equal((await world.session(retained.sessionId)).state, "Stopped");
  host.report({ suspendedDiskMib: 0 });
  await world.settle();

  const offered = host.takeOffer();
  assert.deepEqual([offered.sessionId, offered.turnId], [session.sessionId, turn.turnId]);
});

test("a failed eviction snapshot leaves the box Idle and keeps the start queued until the host suspends the evicted box", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "full", { usage: { ...DEFAULT_USAGE, memoryBudgetMib: BOX } });

  await world.startSession({ prompt: "keep work on the box", tags: [] });
  const idle = host.takeOffer();
  await host.claims(idle);
  await host.completes(idle);
  await failsSnapshot(host, SnapshotRequestSchema.parse(host.take("SnapshotRequest")).snapshotId);
  await failsSnapshot(host, SnapshotRequestSchema.parse(host.take("SnapshotRequest")).snapshotId);
  assert.equal(host.holds("SnapshotRequest"), false);
  assert.equal((await world.session(idle.sessionId)).state, "Idle");
  host.report({ memoryHeldMib: BOX });
  await world.settle();

  const { started } = StartSessionResultSchema.parse(
    await world.tryStartSession({ prompt: "start another session", tags: [] }),
  );
  assert.equal(started.kind, "Started", JSON.stringify(started));
  const { session, turn } = started.started;
  const eviction = SnapshotRequestSchema.parse(host.take("SnapshotRequest"));
  assert.equal(eviction.sessionId, idle.sessionId);
  await failsSnapshot(host, eviction.snapshotId);

  assert.equal((await world.session(idle.sessionId)).state, "Idle");
  const queued = await world.session(session.sessionId);
  assert.deepEqual([queued.state, queued.lastTurnId, queued.lastTurn.state], ["Queued", turn.turnId, "Offered"]);
  await host.beats();

  const requeued = await world.session(session.sessionId);
  assert.deepEqual([requeued.state, requeued.lastTurnId, requeued.lastTurn.state], ["Queued", turn.turnId, "Offered"]);
  assert.equal(host.holds("TurnOffer"), false);
  assert.equal((await world.session(idle.sessionId)).state, "Stopping");

  await host.answersSnapshot(idle.sessionId);
  assert.deepEqual(host.take("BoxSuspend"), { type: "BoxSuspend", sessionId: idle.sessionId, boxId: idle.boxId });
  await host.says({ type: "BoxSuspended", sessionId: idle.sessionId, boxId: idle.boxId, diskBytes: DISK * MIB });
  assert.equal((await world.session(idle.sessionId)).state, "Suspended");
  host.report({ memoryHeldMib: 0, suspendedDiskMib: DISK });
  await world.settle();

  const offered = host.takeOffer();
  assert.deepEqual([offered.sessionId, offered.turnId], [session.sessionId, turn.turnId]);
  await host.claims(offered);
  assert.equal((await world.turn(turn.turnId)).state, "Running");
});

test("a turn to a session with no box, on a host whose memory idle boxes of other sessions hold, suspends the oldest of them and is offered", async (t) => {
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

  assert.deepEqual(host.take("BoxSuspend"), { type: "BoxSuspend", sessionId: oldest.sessionId, boxId: oldest.boxId });
  assert.equal(host.holds("BoxSuspend"), false);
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
  assert.ok(written <= 43, `the send, the eviction and the offer wrote ${written} tenant rows, over the bound of 43`);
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
  assert.deepEqual(host.take("BoxSuspend"), { type: "BoxSuspend", sessionId: oldest.sessionId, boxId: oldest.boxId });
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

test("a turn held for an eviction folds nothing, a send behind it stays cancellable, and the sends left fold in when it goes out", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "full", { usage: { ...DEFAULT_USAGE, memoryBudgetMib: BOX } });
  const foreman = await world.startSession({ prompt: "plan the epic", tags: [] });
  const foremanTurn = host.takeOffer();
  await host.claims(foremanTurn);
  await host.finishes(foremanTurn);
  await host.dropsIdleBox(foremanTurn);
  await world.startSession({ prompt: "idle crew", tags: [] });
  const crew = host.takeOffer();
  await host.claims(crew);
  await host.finishes(crew);

  const head = await world.sendTurn(foreman.sessionId, "resume the epic");
  assert.deepEqual(host.take("BoxSuspend"), { type: "BoxSuspend", sessionId: crew.sessionId, boxId: crew.boxId });
  await world.passes(1);
  const cancelled = await world.sendTurn(foreman.sessionId, "never mind");
  await world.passes(1);
  const folded = await world.sendTurn(foreman.sessionId, "and tag the release");
  const cancel = await world.fetch(world.owner, "POST", `/v1/turns/${cancelled.turnId}/cancel`);
  assert.equal(cancel.status, 200, await cancel.clone().text());
  assert.equal((await world.turn(folded.turnId)).state, "Offered");

  await host.dropsIdleBox(crew);
  const offer = host.takeOffer();
  assert.deepEqual(
    [offer.turnId, offer.prompt],
    [
      head.turnId,
      `Prompt from a send, turn ${head.turnId}:\nresume the epic\n\n---\n\nPrompt from a send, turn ${folded.turnId}:\nand tag the release`,
    ],
  );
});

test("a folded head handed over to a host that must evict first adds a late send after its recorded folds, and a late send that does not fit beside its recorded fold runs next", async (t) => {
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
  await world.passes(1);
  const head = await world.sendTurn(foreman.sessionId, "ship the release", "the release is out");
  await world.passes(1);
  const recorded = await world.sendTurn(
    foreman.sessionId,
    "bump the version in every package manifest and the changelog",
  );
  await updating.finishes(first);
  const offered = updating.takeOffer();
  assert.equal(offered.turnId, head.turnId);

  await updating.says({
    type: "TurnFailed",
    turnId: head.turnId,
    reason: "HostUpdating",
    detail: "the supervisor is updating",
    failedAt: new Date().toISOString(),
  });
  assert.deepEqual(full.take("BoxSuspend"), { type: "BoxSuspend", sessionId: crew.sessionId, boxId: crew.boxId });
  assert.equal(full.holds("TurnOffer"), false, "the turn waits until the evicted box is gone");
  await world.passes(1);
  const late = await world.sendTurn(foreman.sessionId, "and tag it");
  await world.passes(1);
  const goal = GOAL_FOLDS.get("ClaudeCode");
  if (goal === undefined) throw new Error("ClaudeCode takes a goal");
  const section = (turnId: string, prompt: string): string => `Prompt from a send, turn ${turnId}:\n${prompt}`;
  const length = (sections: string[]): number =>
    goal.fold(sections.join("\n\n---\n\n"), "the release is out", GOAL_TURN_CAP).length;
  const headSection = section(head.turnId, "ship the release");
  const room = goal.limit - length([headSection, section(late.turnId, "and tag it"), section(late.turnId, "")]);
  const tight = await world.sendTurn(foreman.sessionId, "x".repeat(room));
  const tightSection = section(tight.turnId, "x".repeat(room));
  assert.ok(length([headSection, tightSection]) <= goal.limit, "it fits beside the head alone");
  assert.ok(
    length([
      headSection,
      section(recorded.turnId, "bump the version in every package manifest and the changelog"),
      tightSection,
    ]) > goal.limit,
    "it does not fit beside the head and its recorded fold",
  );

  await full.dropsIdleBox(crew);
  const replacement = full.takeOffer();
  assert.equal(replacement.turnId, head.turnId);
  const body = offered.prompt.slice(0, offered.prompt.indexOf("\n\nDone when: "));
  assert.ok(
    replacement.prompt.startsWith(
      `${body}\n\n---\n\nPrompt from a send, turn ${late.turnId}:\nand tag it\n\nDone when: `,
    ),
    replacement.prompt,
  );
  const folded = await world.turn(late.turnId);
  assert.deepEqual(folded.state === "Failed" ? [folded.reason, folded.detail.includes(head.turnId)] : [folded.state], [
    "Cancelled",
    true,
  ]);
  assert.equal((await world.turn(tight.turnId)).state, "Offered");

  const start = EventPageSchema.parse(await (await world.fetch(world.owner, "GET", "/v1/events")).json()).lastEventId;
  await full.claims(replacement);
  const lineSeq =
    Number(
      world.tenantSql().exec("SELECT last_line_seq FROM sessions WHERE session_id = ?", replacement.sessionId).one()
        .last_line_seq,
    ) + 1;
  await full.writes(replacement.turnId, lineSeq, ['{"type":"result","subtype":"success","is_error":false}']);
  await full.says({
    type: "TurnComplete",
    turnId: replacement.turnId,
    lastLineSeq: lineSeq,
    completedAt: new Date().toISOString(),
  });
  await full.answersSnapshot(foreman.sessionId);
  const ended = [];
  for (let after = start; ; ) {
    const listed = await world.fetch(
      world.owner,
      "GET",
      `/v1/events?afterEventId=${after}&event=TurnCompleted&event=TurnFailed`,
    );
    assert.equal(listed.status, 200);
    const page = EventPageSchema.parse(await listed.json());
    if (page.events.length === 0) break;
    ended.push(...page.events.map((event) => [event.event, "turnId" in event ? event.turnId : null]));
    after = page.lastEventId;
  }
  assert.deepEqual(ended, [["TurnCompleted", head.turnId]]);
  assert.equal(full.takeOffer().turnId, tight.turnId);
});

test("two starts on a host short of memory suspend one Idle box before the host replies, and the first start is offered once it is suspended", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "full", { usage: { ...DEFAULT_USAGE, memoryBudgetMib: 2 * BOX } });

  const idle: TurnOffer[] = [];
  for (const prompt of ["ended first", "ended second"]) {
    await world.startSession({ prompt, tags: [] });
    const offer = host.takeOffer();
    await host.claims(offer);
    await host.finishes(offer);
    idle.push(offer);
    await world.tick(1000);
  }
  host.report({ memoryHeldMib: 2 * BOX });
  await world.settle();

  const turnIds: string[] = [];
  for (const prompt of ["first start", "second start"]) {
    const { started } = StartSessionResultSchema.parse(await world.tryStartSession({ prompt, tags: [] }));
    assert.equal(started.kind, "Started", JSON.stringify(started));
    if (started.kind === "Started") turnIds.push(started.started.turn.turnId);
  }
  const [oldest] = idle;
  assert.ok(oldest);
  const box = { sessionId: oldest.sessionId, boxId: oldest.boxId };
  assert.deepEqual(host.take("BoxSuspend"), { type: "BoxSuspend", ...box });
  assert.equal(host.received("BoxSuspend").length, 0, "the second start waits on the box already stopping");
  assert.equal(host.holds("TurnOffer"), false);

  await host.says({ type: "BoxSuspended", ...box, diskBytes: DISK * MIB });
  assert.equal(host.holds("BoxSuspend"), false, "the host's last report still counts the suspended box");
  assert.equal(host.takeOffer().turnId, turnIds[0]);
});
