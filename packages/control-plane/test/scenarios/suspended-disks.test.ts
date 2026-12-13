import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxMemoryLimit, ChannelProtocol, SessionSchema, TurnSchema } from "@tumpel/schemas";
import { z } from "zod";
import { request } from "./harness/server.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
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
  const stopped = await world.fetch(world.owner, "POST", `/v1/sessions/${sessionId}/stop`);
  assert.equal(stopped.status, 200, await stopped.clone().text());
  assert.equal(SessionSchema.parse(await stopped.json()).state, "Suspended");
  assert.equal(host.received("BoxTeardown").length, 0);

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

test("a deletion backlog over 100 keys drains in bounded batches within the SQL parameter limit", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const now = Date.now();
  await world.call("listPersonas", { tenantId: TENANT_ID });
  for (let at = 0; at < 105; at++) {
    world
      .tenantSql()
      .exec(
        "INSERT INTO snapshot_deletions (storage_key, attempts, retry_at) VALUES (?, 0, ?)",
        `${TENANT_ID}/snapshots/backlog-${at}`,
        now,
      );
  }
  await world.restartTenant();
  const sql = world.tenantStorage(TENANT_ID).sql;
  const exec = sql.exec.bind(sql);
  let maxParams = 0;
  t.mock.method(sql, "exec", (query: string, ...params: unknown[]) => {
    if (params.length > maxParams) maxParams = params.length;
    assert.ok(params.length <= 100, `SQL query bound ${params.length} parameters, over the 100-parameter limit`);
    return exec(query, ...params);
  });

  assert.equal(await world.alarmStep(), true);
  assert.equal(world.deletionSends.length, 100);
  assert.equal(
    world.tenantSql().exec<{ count: number }>("SELECT COUNT(*) AS count FROM snapshot_deletions").one().count,
    5,
  );

  assert.equal(await world.alarmStep(), true);
  assert.equal(world.deletionSends.length, 105);
  assert.equal(
    world.tenantSql().exec<{ count: number }>("SELECT COUNT(*) AS count FROM snapshot_deletions").one().count,
    0,
  );
  assert.equal(await world.alarmStep(), false);
  assert.equal(maxParams, 100);
});

test("archiving an Idle session holds a concurrent turn until BoxDiscard, then wakes it on a fresh box", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await currentHost(world);
  const { sessionId, boxId } = await idle(world, host, "archive before a racing turn");
  const { storage_key: storageKey } = world
    .tenantSql()
    .exec<{ storage_key: string }>("SELECT storage_key FROM snapshots WHERE session_id = ?", sessionId)
    .one();
  const channel = world.hostChannel(host.hostId);
  const send = channel.send.bind(channel);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let paused = false;
  t.mock.method(channel, "send", async (message: Parameters<typeof send>[0]) => {
    if (message.type === "BoxDiscard" && message.sessionId === sessionId) {
      paused = true;
      reached.resolve();
      await release.promise;
    }
    return send(message);
  });

  const headers = { authorization: `Bearer ${world.owner.token}`, "content-type": "application/json" };
  const archiving = request(`${world.origin}/v1/sessions/${sessionId}/archive`, { method: "POST", headers });
  await Promise.race([reached.promise, archiving]);
  assert.equal(paused, true);

  const sent = await request(`${world.origin}/v1/sessions/${sessionId}/turns`, {
    method: "POST",
    headers,
    body: JSON.stringify({ prompt: "turn racing archive" }),
  });
  assert.equal(sent.status, 200, await sent.clone().text());
  const woken = TurnSchema.parse(await sent.json());
  assert.equal(host.holds("TurnOffer"), false);

  release.resolve();
  const archived = await archiving;
  await world.settle();
  assert.equal(archived.status, 200, await archived.clone().text());
  assert.deepEqual(host.take("BoxDiscard"), { type: "BoxDiscard", sessionId, boxId });
  assert.equal(host.holds("TurnOffer"), false);
  await host.says({ type: "BoxGone", sessionId, boxId });
  const offer = host.takeOffer();
  assert.equal(offer.turnId, woken.turnId);
  assert.notEqual(offer.boxId, boxId);
  assert.equal(host.holds("TurnOffer"), false);

  await assert.rejects(
    host.says({ type: "BoxSuspended", sessionId, boxId, diskBytes: 4_294_967_296 }),
    /not its current box on that host/,
  );
  assert.notEqual((await readSession(world, sessionId)).state, "Suspended");
  assert.deepEqual(
    world.tenantSql().exec("SELECT * FROM suspended_disks WHERE session_id = ?", sessionId).toArray(),
    [],
  );

  await world.tick(0);
  assert.equal(await world.store.head(storageKey), null);
});

test("archiving a Suspended session wakes a concurrent turn on another host while the old host discards its disk", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const holding = await currentHost(world);
  const { sessionId, boxId } = await idle(world, holding, "archive while suspended");
  await holding.says({ type: "BoxSuspended", sessionId, boxId, diskBytes: 4_294_967_296 });
  const other = await world.online(world.owner, "host-2", { protocolVersion: ChannelProtocol.Version });
  const channel = world.hostChannel(holding.hostId);
  const send = channel.send.bind(channel);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.mock.method(channel, "send", async (message: Parameters<typeof send>[0]) => {
    if (message.type === "BoxDiscard" && message.sessionId === sessionId) {
      reached.resolve();
      await release.promise;
    }
    return send(message);
  });

  const headers = { authorization: `Bearer ${world.owner.token}`, "content-type": "application/json" };
  const archiving = request(`${world.origin}/v1/sessions/${sessionId}/archive`, { method: "POST", headers });
  await reached.promise;
  const sent = await request(`${world.origin}/v1/sessions/${sessionId}/turns`, {
    method: "POST",
    headers,
    body: JSON.stringify({ prompt: "turn racing a suspended archive" }),
  });
  assert.equal(sent.status, 200, await sent.clone().text());
  const woken = TurnSchema.parse(await sent.json());
  assert.notEqual(woken.boxId, boxId);

  release.resolve();
  assert.equal((await archiving).status, 200);
  await world.settle();
  assert.deepEqual(holding.take("BoxDiscard"), { type: "BoxDiscard", sessionId, boxId });
  assert.equal(holding.holds("TurnOffer"), false);
  assert.deepEqual(other.takeOffer().boxId, woken.boxId);
});

test("a refused Suspended wake keeps the retained box, so a later BoxGone still stops the session", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await currentHost(world);
  const { sessionId, boxId } = await idle(world, host, "suspend, then refuse the wake");
  await host.says({ type: "BoxSuspended", sessionId, boxId, diskBytes: 4_294_967_296 });
  host.quiet();
  const channel = world.hostChannel(host.hostId);
  const raiseWake = channel.raiseWake.bind(channel);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let paused = false;
  t.mock.method(channel, "raiseWake", async () => {
    if (!paused) {
      paused = true;
      reached.resolve();
      await release.promise;
    }
    return raiseWake();
  });

  const headers = { authorization: `Bearer ${world.owner.token}`, "content-type": "application/json" };
  const sending = request(`${world.origin}/v1/sessions/${sessionId}/turns`, {
    method: "POST",
    headers,
    body: JSON.stringify({ prompt: "wake into a refusal" }),
  });
  await reached.promise;
  await host.reportsHealth("Deteriorated");
  release.resolve();
  const sent = await sending;
  assert.equal(sent.status, 200, await sent.clone().text());
  await world.settle();
  assert.equal(host.holds("TurnOffer"), false);
  const { state, box_id } = world
    .tenantSql()
    .exec<{ state: string; box_id: string }>("SELECT state, box_id FROM sessions WHERE session_id = ?", sessionId)
    .one();
  assert.deepEqual([state, box_id], ["Suspended", boxId]);

  await host.says({ type: "BoxGone", sessionId, boxId });
  assert.equal((await readSession(world, sessionId)).state, "Stopped");
  assert.deepEqual(
    world.tenantSql().exec("SELECT * FROM suspended_disks WHERE session_id = ?", sessionId).toArray(),
    [],
  );
});

test("a Suspended wake that must evict an idle box keeps its retained placement until the offer commits", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", {
    protocolVersion: ChannelProtocol.Version,
    usage: { ...DEFAULT_USAGE, memoryBudgetMib: BoxMemoryLimit.DefaultMib },
  });
  const suspended = await idle(world, host, "suspend first");
  await host.says({ type: "BoxSuspended", ...suspended, diskBytes: 4_294_967_296 });
  const busy = await idle(world, host, "keep the room");
  await host.reports({ memoryHeldMib: BoxMemoryLimit.DefaultMib });

  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${suspended.sessionId}/turns`,
    JSON.stringify({ prompt: "wake past an idle box" }),
  );
  assert.equal(sent.status, 200, await sent.clone().text());
  assert.equal(host.holds("TurnOffer"), false);
  const { state, host_id, box_id } = world
    .tenantSql()
    .exec<{ state: string; host_id: string; box_id: string }>(
      "SELECT state, host_id, box_id FROM sessions WHERE session_id = ?",
      suspended.sessionId,
    )
    .one();
  assert.deepEqual([state, host_id, box_id], ["Suspended", host.hostId, suspended.boxId]);
  assert.notEqual((await readSession(world, busy.sessionId)).state, "Idle");
});

test("a Suspended send that resumes after an archive places as Archived, so a refused offer leaves it Archived", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const holding = await currentHost(world);
  const { sessionId, boxId } = await idle(world, holding, "suspend, then race an archive");
  await holding.says({ type: "BoxSuspended", sessionId, boxId, diskBytes: 4_294_967_296 });
  const other = await world.online(world.owner, "host-2", { protocolVersion: ChannelProtocol.Version });
  other.quiet();
  holding.quiet();
  const prepare = world.db.prepare.bind(world.db);
  const looked = Promise.withResolvers<void>();
  const lookup = Promise.withResolvers<void>();
  let lookups = 0;
  t.mock.method(world.db, "prepare", (query: string) => {
    const statement = prepare(query);
    const listsHosts = query.includes('from "hosts" left join "host_guest_protocols"');
    if (listsHosts) lookups += 1;
    if (!listsHosts || lookups !== 2) return statement;
    const run = statement.run.bind(statement);
    t.mock.method(statement, "run", async () => {
      looked.resolve();
      await lookup.promise;
      return run();
    });
    return statement;
  });
  const channel = world.hostChannel(other.hostId);
  const raiseWake = channel.raiseWake.bind(channel);
  const offering = Promise.withResolvers<void>();
  const offer = Promise.withResolvers<void>();
  let paused = false;
  t.mock.method(channel, "raiseWake", async () => {
    if (!paused) {
      paused = true;
      offering.resolve();
      await offer.promise;
    }
    return raiseWake();
  });

  const headers = { authorization: `Bearer ${world.owner.token}`, "content-type": "application/json" };
  const sending = request(`${world.origin}/v1/sessions/${sessionId}/turns`, {
    method: "POST",
    headers,
    body: JSON.stringify({ prompt: "wake racing an archive" }),
  });
  await looked.promise;
  const archived = await request(`${world.origin}/v1/sessions/${sessionId}/archive`, { method: "POST", headers });
  assert.equal(archived.status, 200, await archived.clone().text());
  lookup.resolve();
  await offering.promise;
  await other.reportsHealth("Deteriorated");
  offer.resolve();
  assert.equal((await sending).status, 200);
  await world.settle();

  assert.equal(holding.holds("TurnOffer"), false);
  assert.equal(other.holds("TurnOffer"), false);
  assert.equal((await readSession(world, sessionId)).state, "Archived");
  assert.deepEqual(
    world.tenantSql().exec("SELECT * FROM suspended_disks WHERE session_id = ?", sessionId).toArray(),
    [],
  );
});

test("a pending discard survives a tenant restart and holds the wake until BoxGone", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await currentHost(world);
  const { sessionId, boxId } = await idle(world, host, "archive, then restart the tenant");
  const archived = await world.fetch(world.owner, "POST", `/v1/sessions/${sessionId}/archive`);
  assert.equal(archived.status, 200, await archived.clone().text());
  assert.deepEqual(host.take("BoxDiscard"), { type: "BoxDiscard", sessionId, boxId });
  await world.restartTenant();

  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${sessionId}/turns`,
    JSON.stringify({ prompt: "wake after the restart" }),
  );
  assert.equal(sent.status, 200, await sent.clone().text());
  assert.equal(host.holds("TurnOffer"), false);

  await host.says({ type: "BoxGone", sessionId, boxId });
  const offer = host.takeOffer();
  assert.equal(offer.turnId, TurnSchema.parse(await sent.json()).turnId);
  assert.notEqual(offer.boxId, boxId);
});

test("a restart before the host stores BoxDiscard resends it on the old host's next heartbeat after a wake elsewhere", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const holding = await currentHost(world);
  const { sessionId, boxId } = await idle(world, holding, "suspend, then archive into a restart");
  await holding.says({ type: "BoxSuspended", sessionId, boxId, diskBytes: 4_294_967_296 });
  const other = await world.online(world.owner, "host-2", { protocolVersion: ChannelProtocol.Version });
  holding.quiet();
  const channel = world.hostChannel(holding.hostId);
  const send = channel.send.bind(channel);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let cut = false;
  t.mock.method(channel, "send", async (message: Parameters<typeof send>[0]) => {
    if (cut || message.type !== "BoxDiscard") return send(message);
    cut = true;
    reached.resolve();
    await release.promise;
  });

  const headers = { authorization: `Bearer ${world.owner.token}`, "content-type": "application/json" };
  const archiving = request(`${world.origin}/v1/sessions/${sessionId}/archive`, { method: "POST", headers });
  await reached.promise;
  await world.restartTenant();
  release.resolve();
  await archiving;
  assert.equal((await readSession(world, sessionId)).state, "Archived");
  assert.equal(holding.holds("BoxDiscard"), false);

  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${sessionId}/turns`,
    JSON.stringify({ prompt: "wake elsewhere after the cut discard" }),
  );
  assert.equal(sent.status, 200, await sent.clone().text());
  assert.equal(other.takeOffer().turnId, TurnSchema.parse(await sent.json()).turnId);

  await holding.beats();
  assert.deepEqual(holding.take("BoxDiscard"), { type: "BoxDiscard", sessionId, boxId });
  await holding.says({ type: "BoxGone", sessionId, boxId });
  assert.deepEqual(
    world.tenantSql().exec("SELECT * FROM pending_discards WHERE session_id = ?", sessionId).toArray(),
    [],
  );
});

test("revoking a host stops its suspended sessions and clears their retained disks", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await currentHost(world);
  const { sessionId, boxId } = await idle(world, host, "revoke my host while suspended");
  await host.says({ type: "BoxSuspended", sessionId, boxId, diskBytes: 4_294_967_296 });

  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200, await revoked.clone().text());

  assert.equal((await readSession(world, sessionId)).state, "Stopped");
  assert.deepEqual(
    world.tenantSql().exec("SELECT * FROM suspended_disks WHERE session_id = ?", sessionId).toArray(),
    [],
  );
});
