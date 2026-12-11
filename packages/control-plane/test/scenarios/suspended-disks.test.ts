import assert from "node:assert/strict";
import { test } from "node:test";
import { ChannelProtocol, SessionSchema } from "@tumpel/schemas";
import { z } from "zod";
import { type Host, TENANT_ID, World } from "./harness/world.ts";

type Session = z.infer<typeof SessionSchema>;

const readSession = async (world: World, sessionId: string): Promise<Session> => {
  const response = await world.fetch(world.owner, "GET", `/v1/sessions/${sessionId}`);
  assert.equal(response.status, 200, await response.clone().text());
  return SessionSchema.parse(await response.json());
};

const idle = async (world: World, host: Host, prompt: string): Promise<{ sessionId: string; boxId: string }> => {
  const { sessionId } = await world.startSession({ prompt, tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.finishes(offer);
  return { sessionId, boxId: offer.boxId };
};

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

const currentHost = (world: World): Promise<Host> =>
  world.online(world.owner, "host-1", { protocolVersion: ChannelProtocol.Version });

test("BoxSuspended records the retained disk, BoxGone stops the session, and time never archives it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await currentHost(world);
  assert.equal(host.welcomedVersion(), 52);
  const { sessionId, boxId } = await idle(world, host, "retain my disk");
  const before = Date.now();

  await host.says({ type: "BoxSuspended", sessionId, boxId, diskBytes: 4_294_967_296 });

  assert.equal((await readSession(world, sessionId)).state, "Suspended");
  const retained = world
    .tenantSql()
    .exec<{
      session_id: string;
      box_id: string;
      disk_bytes: number;
      retained_at: number;
      last_used_at: number;
    }>(
      "SELECT session_id, box_id, disk_bytes, retained_at, last_used_at FROM suspended_disks WHERE session_id = ?",
      sessionId,
    )
    .toArray();
  assert.equal(retained.length, 1);
  const disk = retained[0];
  assert.ok(disk !== undefined);
  assert.equal(disk.session_id, sessionId);
  assert.equal(disk.box_id, boxId);
  assert.equal(disk.disk_bytes, 4_294_967_296);
  assert.ok(disk.retained_at >= before && disk.retained_at <= Date.now());
  assert.equal(disk.last_used_at, disk.retained_at);
  assert.deepEqual(
    events(world, sessionId).filter((event) => event === "SessionSuspended"),
    ["SessionSuspended"],
  );

  await host.says({ type: "BoxGone", sessionId, boxId });

  assert.equal((await readSession(world, sessionId)).state, "Stopped");
  assert.deepEqual(
    world.tenantSql().exec("SELECT * FROM suspended_disks WHERE session_id = ?", sessionId).toArray(),
    [],
  );
  assert.equal(world.deletionSends.length, 0);
  host.quiet();

  await world.tick(13 * 60 * 60 * 1000);

  assert.equal((await readSession(world, sessionId)).state, "Stopped");
  assert.equal(world.deletionSends.length, 0);

  world.deletionSends.push({
    body: { tenantId: TENANT_ID, sessionId, stoppedEventId: 1 },
    sentAt: Date.now(),
  });
  await world.tick(0);

  assert.deepEqual(
    world.deletionDeliveries.map((delivery) => delivery.outcome),
    ["Acked"],
  );
  assert.equal((await readSession(world, sessionId)).state, "Stopped");
});

test("SuspendedDiskEvicted archives and acks before queued snapshot deletion", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await currentHost(world);
  const { sessionId, boxId } = await idle(world, host, "evict my retained disk");
  await host.says({ type: "BoxSuspended", sessionId, boxId, diskBytes: 8_589_934_592 });
  const subscription = await world.subscribe(await world.session(sessionId), {
    prompt: "keep delivering after archive",
    goal: "the subscription survives",
    events: ["TurnCompleted"],
    crewTags: [],
  });
  const { storage_key: storageKey } = world
    .tenantSql()
    .exec<{ storage_key: string }>("SELECT storage_key FROM snapshots WHERE session_id = ?", sessionId)
    .one();
  const transcript = `${TENANT_ID}/transcripts/${sessionId}/`;
  assert.notEqual(await world.store.head(storageKey), null);
  assert.ok((await world.store.list({ prefix: transcript })).objects.length > 0);

  const seq = host.send({ type: "SuspendedDiskEvicted", sessionId, boxId, diskBytes: 8_589_934_592 });
  await host.acks(seq);
  await world.settle();

  assert.equal((await readSession(world, sessionId)).state, "Archived");
  assert.deepEqual(
    world.tenantSql().exec("SELECT * FROM suspended_disks WHERE session_id = ?", sessionId).toArray(),
    [],
  );
  assert.deepEqual(
    events(world, sessionId).filter((event) => event === "SessionArchived"),
    ["SessionArchived"],
  );
  assert.equal((await world.subscription(subscription.subscriptionId)).state, "Active");
  assert.equal(world.deletionSends.length, 1);
  assert.equal(world.deletionDeliveries.length, 0);
  assert.notEqual(await world.store.head(storageKey), null, "the frame ack preceded object storage deletion");

  await world.tick(0);

  assert.equal(await world.store.head(storageKey), null);
  assert.deepEqual(
    world.deletionDeliveries.map((delivery) => delivery.outcome),
    ["Acked"],
  );
  assert.ok((await world.store.list({ prefix: transcript })).objects.length > 0, "the transcript stays readable");
});

test("explicit archive of a suspended session queues deletion instead of waiting for object storage", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await currentHost(world);
  const { sessionId, boxId } = await idle(world, host, "archive my retained disk");
  await host.says({ type: "BoxSuspended", sessionId, boxId, diskBytes: 2_147_483_648 });
  const { storage_key: storageKey } = world
    .tenantSql()
    .exec<{ storage_key: string }>("SELECT storage_key FROM snapshots WHERE session_id = ?", sessionId)
    .one();

  const response = await world.fetch(world.owner, "POST", `/v1/sessions/${sessionId}/archive`);

  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(SessionSchema.parse(await response.json()).state, "Archived");
  assert.deepEqual(
    world.tenantSql().exec("SELECT * FROM suspended_disks WHERE session_id = ?", sessionId).toArray(),
    [],
  );
  assert.equal(world.deletionSends.length, 1);
  assert.equal(world.deletionDeliveries.length, 0);
  assert.notEqual(await world.store.head(storageKey), null, "the API response preceded object storage deletion");

  await world.tick(0);

  assert.equal(await world.store.head(storageKey), null);
  assert.deepEqual(
    world.deletionDeliveries.map((delivery) => delivery.outcome),
    ["Acked"],
  );
});

test("an eviction keeps its deletion intent when the queue send fails and retries from the tenant alarm", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await currentHost(world);
  const { sessionId, boxId } = await idle(world, host, "retry my snapshot deletion");
  await host.says({ type: "BoxSuspended", sessionId, boxId, diskBytes: 4_294_967_296 });
  const { storage_key: storageKey } = world
    .tenantSql()
    .exec<{ storage_key: string }>("SELECT storage_key FROM snapshots WHERE session_id = ?", sessionId)
    .one();
  world.failNextDeletionSend();

  const seq = host.send({ type: "SuspendedDiskEvicted", sessionId, boxId, diskBytes: 4_294_967_296 });
  await host.acks(seq);
  await world.settle();

  assert.equal((await readSession(world, sessionId)).state, "Archived");
  assert.equal(world.deletionSends.length, 0);
  assert.notEqual(await world.store.head(storageKey), null);
  const pending = world
    .tenantSql()
    .exec<{ attempts: number; retry_at: number }>(
      "SELECT attempts, retry_at FROM snapshot_deletions WHERE storage_key = ?",
      storageKey,
    )
    .one();
  assert.equal(pending.attempts, 1);
  assert.equal(pending.retry_at, Date.now() + 60_000);
  host.quiet();

  await world.tick(60_000);
  assert.equal(await world.alarmStep(), true);

  assert.equal(world.deletionSends.length, 1);
  assert.deepEqual(world.tenantSql().exec("SELECT * FROM snapshot_deletions").toArray(), []);
  assert.notEqual(await world.store.head(storageKey), null);

  await world.tick(0);

  assert.equal(await world.store.head(storageKey), null);
  assert.deepEqual(
    world.deletionDeliveries.map((delivery) => delivery.outcome),
    ["Acked"],
  );
});
