import assert from "node:assert/strict";
import { test } from "node:test";
import { ChannelProtocol, RawTranscriptPageSchema, TurnFailureSchema } from "@tumpel/schemas";
import { z } from "zod";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { type Host, SETTINGS, TENANT_ID, UNMETERED, World } from "./harness/world.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const BoxTeardownSchema = z.object({ boxId: z.string() });
const McpTextSchema = z.object({ result: z.object({ content: z.array(z.object({ text: z.string() })) }) });

const transcriptRead = async (world: World, sessionId: string): Promise<z.infer<typeof RawTranscriptPageSchema>> => {
  const response = await world.fetch(
    world.owner,
    "POST",
    "/mcp",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "tumpel_transcript_read", arguments: { sessionId } },
    }),
  );
  assert.equal(response.status, 200, await response.clone().text());
  const text = McpTextSchema.parse(await response.json()).result.content[0]?.text;
  assert.ok(text);
  return RawTranscriptPageSchema.parse(JSON.parse(text));
};

const stoppedSession = async (world: World, host: Host, prompt: string): Promise<string> => {
  const { sessionId } = await world.startSession({ prompt, tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.finishes(offer);
  await stops(world, host, sessionId);
  return sessionId;
};

const stops = async (world: World, host: Host, sessionId: string): Promise<void> => {
  await world.call("stopSession", { tenantId: TENANT_ID, sessionId, cancelledBy: null, now: Date.now() });
  const teardown = BoxTeardownSchema.parse(host.take("BoxTeardown"));
  await host.says({ type: "BoxGone", sessionId, boxId: teardown.boxId });
  assert.equal((await world.session(sessionId)).state, "Stopped");
};

const snapshotPrefixes = (world: World, sessionId: string): string[] =>
  world
    .tenantSql()
    .exec<{ storage_key: string }>("SELECT storage_key FROM snapshots WHERE session_id = ?", sessionId)
    .toArray()
    .map((row) => row.storage_key);

const transcriptPrefix = (sessionId: string): string => `${TENANT_ID}/transcripts/${sessionId}/`;

const storedKeys = async (world: World, prefixes: string[]): Promise<string[]> => {
  const keys: string[] = [];
  for (const prefix of prefixes) keys.push(...(await world.store.list({ prefix })).objects.map((object) => object.key));
  return keys;
};

test("a stopped session is archived twelve hours after it stops, its snapshots leave the bucket and its transcript stays readable", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({ prompt: "store a transcript and a snapshot", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  const lines = [
    '{"type":"assistant","message":{"content":[{"type":"text","text":"working"}]}}',
    '{"type":"assistant","message":{"content":[{"type":"text","text":"done"}]}}',
    '{"type":"result","subtype":"success","is_error":false}',
  ];
  await host.writes(offer.turnId, 1, lines);
  await host.says({
    type: "TurnComplete",
    turnId: offer.turnId,
    lastLineSeq: lines.length,
    completedAt: new Date(Date.now()).toISOString(),
  });
  await host.answersSnapshot(sessionId);
  await stops(world, host, sessionId);
  host.quiet();
  const snapshots = snapshotPrefixes(world, sessionId);
  assert.equal(snapshots.length, 1, "the turn stored a snapshot");
  const storedSnapshots = await storedKeys(world, snapshots);
  assert.deepEqual(
    world.archiveSends.map((send) => send.delaySeconds),
    [43200],
  );

  await world.tick(11 * HOUR_MS + 59 * MINUTE_MS);
  assert.equal((await world.session(sessionId)).state, "Stopped");
  assert.deepEqual(await storedKeys(world, snapshots), storedSnapshots);

  await world.tick(2 * MINUTE_MS);
  assert.equal((await world.session(sessionId)).state, "Archived");
  assert.deepEqual(await storedKeys(world, snapshots), []);
  const transcript = await transcriptRead(world, sessionId);
  assert.equal(transcript.sessionState, "Archived");
  assert.equal(transcript.cursor, lines.length);
  assert.equal(transcript.finished, true);
  assert.deepEqual(
    transcript.lines.map(({ lineSeq, turnId, text }) => ({ lineSeq, turnId, text })),
    lines.map((text, index) => ({ lineSeq: index + 1, turnId: offer.turnId, text })),
  );
  assert.deepEqual(
    world.archiveDeliveries.map((delivery) => delivery.outcome),
    ["Acked"],
  );
});

test("the session archive delay comes from the control plane settings", async (t) => {
  const world = await World.open({
    vars: { TUMPEL_SETTINGS: { ...SETTINGS, sessionArchiveDelaySeconds: 60 } },
  });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  await stoppedSession(world, host, "archive on the configured delay");

  assert.deepEqual(
    world.archiveSends.map((send) => send.delaySeconds),
    [60],
  );
});

test("a session resumed, stopped again or deleted within the twelve hours is left alone by the first stop's message", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const resumed = await stoppedSession(world, host, "resume me");
  const restopped = await stoppedSession(world, host, "stop me twice");
  const deleted = await stoppedSession(world, host, "delete me");
  const restoppedSnapshots = snapshotPrefixes(world, restopped);
  await world.tick(30 * MINUTE_MS);

  await world.sendTurn(resumed, "keep working");
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.finishes(offer);
  const resumedSnapshots = snapshotPrefixes(world, resumed);
  await world.sendTurn(restopped, "work once more");
  const again = host.takeOffer();
  await host.claims(again);
  await host.finishes(again);
  await stops(world, host, restopped);
  const restoppedLater = [...restoppedSnapshots, ...snapshotPrefixes(world, restopped)];
  await world.call("deleteSession", { tenantId: TENANT_ID, sessionId: deleted });
  host.quiet();
  await world.tick(690 * MINUTE_MS);
  await host.beats();

  assert.equal((await world.session(resumed)).state, "Idle");
  assert.notDeepEqual(await storedKeys(world, resumedSnapshots), []);
  assert.notDeepEqual(await storedKeys(world, [transcriptPrefix(resumed)]), []);
  assert.equal((await world.session(restopped)).state, "Stopped");
  assert.notDeepEqual(await storedKeys(world, restoppedLater), []);
  assert.deepEqual(await storedKeys(world, [transcriptPrefix(deleted)]), []);
  assert.deepEqual(
    world.archiveDeliveries.map((delivery) => delivery.outcome),
    ["Acked", "Acked", "Acked"],
  );

  await world.tick(30 * MINUTE_MS);
  assert.equal((await world.session(restopped)).state, "Archived");
  assert.deepEqual(await storedKeys(world, restoppedLater), []);
  const transcript = await transcriptRead(world, restopped);
  assert.equal(transcript.sessionState, "Archived");
  assert.equal(transcript.cursor, 2);
  assert.equal(transcript.finished, true);
  assert.equal(transcript.lines.length, 2);
});

const events = (world: World, sessionId: string): string[] =>
  z
    .object({ event: z.string() })
    .array()
    .parse(
      world
        .tenantSql()
        .exec(
          "SELECT json_extract(payload, '$.event') AS event FROM events JOIN event_sessions USING (event_id) WHERE session_id = ? ORDER BY event_id",
          sessionId,
        )
        .toArray(),
    )
    .map((row) => row.event);

const redelivers = (world: World, body: unknown, delaySeconds: number): void => {
  world.archiveSends.push({ body, delaySeconds, sentAt: Date.now() });
};

test("the twelve-hour archive appends SessionArchived, and a second delivery of the same message changes nothing", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const sessionId = await stoppedSession(world, host, "archive me once");
  host.quiet();
  await world.tick(12 * HOUR_MS + MINUTE_MS);
  assert.equal(events(world, sessionId).filter((event) => event === "SessionArchived").length, 1);
  const [sent] = world.archiveSends;

  redelivers(world, sent?.body, 0);
  await world.tick(MINUTE_MS);

  assert.equal((await world.session(sessionId)).state, "Archived");
  assert.equal(events(world, sessionId).filter((event) => event === "SessionArchived").length, 1);
  assert.deepEqual(
    world.archiveDeliveries.map((delivery) => delivery.outcome),
    ["Acked", "Acked"],
  );
});

test("a session archived by hand at 30 minutes keeps its transcript past the twelve-hour mark", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const sessionId = await stoppedSession(world, host, "archive me by hand");
  await world.tick(30 * MINUTE_MS);
  await world.call("archiveSession", { tenantId: TENANT_ID, sessionId, now: Date.now() });
  host.quiet();

  await world.tick(689 * MINUTE_MS);
  const before = await transcriptRead(world, sessionId);
  assert.equal(before.sessionState, "Archived");
  assert.equal(before.finished, true);
  assert.equal(before.lines.length, 1);

  await world.tick(2 * MINUTE_MS);
  const after = await transcriptRead(world, sessionId);
  assert.equal(after.sessionState, "Archived");
  assert.equal(after.cursor, before.cursor);
  assert.equal(after.finished, true);
  assert.deepEqual(after.lines, before.lines);
});

test("an R2 delete that throws once leaves the session Archived and retries after 60 seconds, and the retry deletes the rest", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const sessionId = await stoppedSession(world, host, "fail my first delete");
  host.quiet();
  const snapshots = snapshotPrefixes(world, sessionId);
  const remove = t.mock.method(world.store, "delete");
  remove.mock.mockImplementationOnce(async () => {
    throw new Error("object storage refused the delete");
  });

  await world.tick(12 * HOUR_MS + MINUTE_MS);
  assert.equal((await world.session(sessionId)).state, "Archived");
  assert.notDeepEqual(await storedKeys(world, snapshots), []);
  assert.deepEqual(
    world.archiveDeliveries.map((delivery) => delivery.outcome),
    [{ retryDelaySeconds: 60 }],
  );

  redelivers(world, world.archiveSends[0]?.body, 60);
  await world.tick(MINUTE_MS);
  assert.deepEqual(await storedKeys(world, snapshots), []);
  assert.equal((await transcriptRead(world, sessionId)).lines.length, 1);
  assert.deepEqual(world.archiveDeliveries.at(-1)?.outcome, "Acked");
});

test("a session whose prebuild is done is never sent to the archive queue", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  await world.startPrebuild();
  const build = host.takeOffer();
  await host.claims(build);
  await host.finishes(build);
  const teardown = BoxTeardownSchema.parse(host.take("BoxTeardown"));
  await host.says({ type: "BoxGone", sessionId: build.sessionId, boxId: teardown.boxId });

  assert.equal((await world.session(build.sessionId)).state, "Stopped");
  assert.deepEqual(
    world
      .tenantSql()
      .exec<{ state: string }>("SELECT state FROM prebuilds")
      .toArray()
      .map((row) => row.state),
    ["Done"],
  );
  assert.deepEqual(world.archiveSends, []);
});

test("a stopped session holding a turn that waits for room is left alone after twelve hours", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);
  assert.equal((await world.session(sessionId)).state, "Stopped");
  const snapshots = snapshotPrefixes(world, sessionId);
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();
  const held = await world.sendTurn(sessionId, "wait for a box");
  host.quiet();

  await world.tick(12 * HOUR_MS + MINUTE_MS);
  await host.beats();

  assert.equal((await world.turn(held.turnId)).state, "Offered");
  assert.equal((await world.session(sessionId)).state, "Stopped");
  assert.notDeepEqual(await storedKeys(world, snapshots), []);
  assert.deepEqual(
    world.archiveDeliveries.map((delivery) => delivery.outcome),
    ["Acked"],
  );
});

test("a stopped session holding a resend for a plan reset hours away is left alone after twelve hours", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: ChannelProtocol.Version });
  const { sessionId } = await world.startSession({ prompt: "finish after the reset", tags: [], boxRetention: "Off" });
  const first = host.takeOffer();
  await host.claims(first);
  const reset = Date.now() + 13 * HOUR_MS;
  await host.says({
    type: "TurnFailed",
    turnId: first.turnId,
    reason: "PlanLimitReached",
    detail: "The thirteen-hour plan limit was reached",
    failedAt: new Date().toISOString(),
    resetsAt: new Date(reset).toISOString(),
  });
  await host.answersSnapshot(sessionId);
  assert.equal((await host.next("BoxTeardown")).boxId, first.boxId);
  await host.dropsIdleBox(first);
  assert.equal((await world.session(sessionId)).state, "Stopped");
  const snapshots = snapshotPrefixes(world, sessionId);
  host.quiet();

  await world.tick(12 * HOUR_MS + MINUTE_MS);

  assert.equal((await world.session(sessionId)).state, "Stopped");
  const failed = await world.fetch(world.owner, "GET", `/v1/turns/${first.turnId}/failure`);
  assert.equal(TurnFailureSchema.parse(await failed.json()).resendAt, new Date(reset).toISOString());
  assert.notDeepEqual(await storedKeys(world, snapshots), []);
  assert.deepEqual(
    world.archiveDeliveries.map((delivery) => delivery.outcome),
    ["Acked"],
  );
});
