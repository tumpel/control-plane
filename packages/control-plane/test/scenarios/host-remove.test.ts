import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CloseCode,
  HostSchema,
  PersonaSchema,
  ProblemSchema,
  ReportedHostUsageSchema,
  SessionSchema,
  TurnSchema,
} from "@tumpel/schemas";
import { z } from "zod";
import { RELEASE_CACHE_MS } from "../../src/releases.ts";
import { transcriptPrefix } from "../../src/transcript.ts";
import { openSocket } from "./harness/server.ts";
import { TENANT_ID, World } from "./harness/world.ts";

const HELD_GIVE_UP_MS = 5_000;
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;

const within = async <T>(what: string, reached: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof realSetTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = realSetTimeout(
      () => reject(new Error(`gave up after ${HELD_GIVE_UP_MS} ms waiting for ${what}`)),
      HELD_GIVE_UP_MS,
    );
  });
  try {
    return await Promise.race([reached, deadline]);
  } finally {
    realClearTimeout(timer);
  }
};

const listed = async (world: World, path: string, hostId: string): Promise<string[]> => {
  const response = await world.fetch(world.owner, "GET", path);
  assert.equal(response.status, 200, await response.clone().text());
  const schema = path === "/v1/hosts" ? HostSchema : ReportedHostUsageSchema;
  return schema
    .array()
    .parse(await response.json())
    .map((row) => row.hostId)
    .filter((id) => id === hostId);
};

const centralRows = (world: World, hostId: string): number =>
  ["hosts", "host_channel_protocols", "host_guest_protocols"]
    .map((table) => world.db.sql.exec(`SELECT host_id FROM ${table} WHERE host_id = ?`, hostId).toArray().length)
    .reduce((sum, rows) => sum + rows, 0);

const failures = (world: World, turnId: string) => ({
  events: world
    .tenantSql()
    .exec("SELECT payload FROM events")
    .toArray()
    .map((row) => JSON.parse(String(row.payload)) as { event: string; turnId?: string })
    .filter((event) => event.event === "TurnFailed" && event.turnId === turnId).length,
  rows: world.tenantSql().exec("SELECT turn_id FROM turn_failures WHERE turn_id = ?", turnId).toArray().length,
});

const readTurn = async (world: World, turnId: string) => {
  const response = await world.fetch(world.owner, "GET", `/v1/turns/${turnId}`);
  assert.equal(response.status, 200, await response.clone().text());
  return TurnSchema.parse(await response.json());
};

const sendTurn = async (world: World, sessionId: string, prompt: string): Promise<string> => {
  const sent = await world.fetch(world.owner, "POST", `/v1/sessions/${sessionId}/turns`, JSON.stringify({ prompt }));
  assert.equal(sent.status, 200, await sent.clone().text());
  return TurnSchema.parse(await sent.json()).turnId;
};

const stops = (world: World, sessionId: string): number =>
  world
    .tenantSql()
    .exec("SELECT payload FROM events")
    .toArray()
    .map((row) => JSON.parse(String(row.payload)) as { event: string; sessionId?: string })
    .filter((event) => event.event === "SessionStopped" && event.sessionId === sessionId).length;

const ledgerSent = (world: World, hostId: string): number =>
  Number(world.hostStorage(hostId).sql.exec("SELECT sent FROM ledger").toArray()[0]?.sent ?? 0);

test("removing a host with a running turn and a queued one fails the running turn once, stops the session, and starts the queued turn on another host from the saved snapshot", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "host-1", { protocolVersion: 44 });
  host.quiet();
  const session = await world.startSession({ prompt: "save a snapshot", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  const running = await sendTurn(world, session.sessionId, "run while the host is removed");
  await host.claims(host.takeOffer());
  const queued = await sendTurn(world, session.sessionId, "wait behind the running turn");
  assert.equal((await readTurn(world, queued)).state, "Offered");
  const sentBefore = ledgerSent(world, host.hostId);
  const stoppedBefore = stops(world, session.sessionId);
  const other = await world.online(world.owner, "host-2", { protocolVersion: 44 });
  other.quiet();

  const removed = await world.fetch(world.owner, "DELETE", `/v1/hosts/${host.hostId}`);
  assert.equal(removed.status, 204, await removed.clone().text());
  assert.equal((await host.closed()).code, CloseCode.Revoked);
  const failed = await readTurn(world, running);
  assert.deepEqual([failed.state, failed.state === "Failed" && failed.reason], ["Failed", "HostRevoked"]);
  assert.deepEqual(failures(world, running), { events: 1, rows: 1 });
  assert.equal(stops(world, session.sessionId), stoppedBefore + 1);
  assert.equal(ledgerSent(world, host.hostId), sentBefore);
  assert.equal(centralRows(world, host.hostId), 0);
  assert.deepEqual(await listed(world, "/v1/hosts", host.hostId), []);
  assert.deepEqual(await listed(world, "/v1/hosts/usage", host.hostId), []);

  const restoring = await other.next("TurnOffer");
  assert.deepEqual([restoring.turnId, restoring.snapshots.length], [queued, 1]);
  const moved = await world.fetch(world.owner, "GET", `/v1/sessions/${session.sessionId}`);
  const movedSession = SessionSchema.parse(await moved.json());
  assert.ok("hostId" in movedSession);
  assert.equal(movedSession.hostId, other.hostId);
  assert.equal(ledgerSent(world, host.hostId), sentBefore);
});

test("two removals racing on a running turn answer 204 and 404 and fail the turn once", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "host-1", { protocolVersion: 44 });
  host.quiet();
  const session = await world.startSession({ prompt: "run while two removals race", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);

  const tailRead = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const list = world.store.list.bind(world.store);
  t.mock.method(world.store, "list", async (options?: Parameters<typeof list>[0]) => {
    if (options?.prefix === transcriptPrefix(TENANT_ID, session.sessionId)) {
      tailRead.resolve();
      await held.promise;
    }
    return list(options);
  });
  const tenant = world.tenantSteps() as unknown as { forgetHostUsage(...args: unknown[]): Promise<void> };
  const forget = tenant.forgetHostUsage.bind(tenant);
  const secondForgets = Promise.withResolvers<void>();
  let forgets = 0;
  t.mock.method(tenant, "forgetHostUsage", (...args: unknown[]) => {
    forgets += 1;
    if (forgets === 2) secondForgets.resolve();
    return forget(...args);
  });

  const first = world.fetch(world.owner, "DELETE", `/v1/hosts/${host.hostId}`);
  let second: Promise<Response> | undefined;
  try {
    await within("the first removal to read the transcript tail", tailRead.promise);
    second = world.fetch(world.owner, "DELETE", `/v1/hosts/${host.hostId}`);
    await within("the second removal to reach the tenant", secondForgets.promise);
  } finally {
    held.resolve();
  }
  const statuses = [(await first).status, (await second).status].sort();
  assert.deepEqual(statuses, [204, 404]);
  assert.deepEqual(failures(world, offer.turnId), { events: 1, rows: 1 });
  assert.equal(centralRows(world, host.hostId), 0);
});

test("a held turn behind an unanswered snapshot on a removed host is placed only after its request fails, from the last stored snapshot, and overlapping removals fail each request and turn once", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "host-1", { protocolVersion: 44 });
  host.quiet();
  const running = await world.startSession({ prompt: "run while the host is removed", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  const listed = await world.fetch(world.owner, "GET", "/v1/personas");
  const [persona] = PersonaSchema.array().parse(await listed.json());
  assert.ok(persona);
  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({
      personaId: persona.personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "save a snapshot",
      boxRetention: "Off",
    }),
  );
  assert.equal(started.status, 200, await started.clone().text());
  const snapshotting = z.object({ session: SessionSchema }).parse(await started.json()).session;
  const saved = host.takeOffer();
  await host.claims(saved);
  await host.finishes(saved);
  const state = async () =>
    SessionSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/sessions/${snapshotting.sessionId}`)).json())
      .state;
  await host.dropsIdleBox(saved);
  await sendTurn(world, snapshotting.sessionId, "change more before the removal");
  const unsaved = await host.next("TurnOffer");
  await host.claims(unsaved);
  const held = await sendTurn(world, snapshotting.sessionId, "wait for the snapshot");
  await host.completes(unsaved);
  await host.says({
    type: "TurnFailed",
    turnId: unsaved.turnId,
    reason: "HarnessExited",
    detail: "the harness exited before the snapshot was stored",
    failedAt: new Date(Date.now()).toISOString(),
  });
  const snapshotIds = world
    .tenantSql()
    .exec("SELECT snapshot_id FROM snapshot_requests WHERE session_id = ?", snapshotting.sessionId)
    .toArray()
    .map((row) => String(row.snapshot_id));
  assert.equal(snapshotIds.length, 1);
  assert.equal(await state(), "Stopping");
  assert.equal((await readTurn(world, held)).state, "Offered");
  const other = await world.online(world.owner, "host-2", { protocolVersion: 44 });
  other.quiet();
  await other.reports({ memoryHeldMib: 2048 });

  const otherChannel = world.hostChannel(other.hostId) as unknown as {
    send(message: { type: string }): Promise<string>;
  };
  const send = otherChannel.send.bind(otherChannel);
  const failuresAtOffer: string[][] = [];
  t.mock.method(otherChannel, "send", (message: { type: string }) => {
    if (message.type === "TurnOffer")
      failuresAtOffer.push(
        snapshotIds.flatMap((snapshotId) =>
          world
            .tenantSql()
            .exec("SELECT reason FROM snapshot_failures WHERE snapshot_id = ?", snapshotId)
            .toArray()
            .map((row) => String(row.reason)),
        ),
      );
    return send(message);
  });
  const tailRead = Promise.withResolvers<void>();
  const tail = Promise.withResolvers<void>();
  const list = world.store.list.bind(world.store);
  t.mock.method(world.store, "list", async (options?: Parameters<typeof list>[0]) => {
    if (options?.prefix === transcriptPrefix(TENANT_ID, running.sessionId)) {
      tailRead.resolve();
      await tail.promise;
    }
    return list(options);
  });
  const tenant = world.tenantSteps() as unknown as {
    forgetHostUsage(...args: unknown[]): Promise<void>;
    hostHeartbeat(...args: unknown[]): Promise<void>;
  };
  const forget = tenant.forgetHostUsage.bind(tenant);
  const secondForgets = Promise.withResolvers<void>();
  let forgets = 0;
  t.mock.method(tenant, "forgetHostUsage", (...args: unknown[]) => {
    forgets += 1;
    if (forgets === 2) secondForgets.resolve();
    return forget(...args);
  });
  const heartbeat = tenant.hostHeartbeat.bind(tenant);
  const otherBeat = Promise.withResolvers<void>();
  t.mock.method(tenant, "hostHeartbeat", async (...args: unknown[]) => {
    await heartbeat(...args);
    if (args[1] === other.hostId) otherBeat.resolve();
  });

  const first = world.fetch(world.owner, "DELETE", `/v1/hosts/${host.hostId}`);
  let second: Promise<Response> | undefined;
  try {
    await within("the first removal to read the running turn's transcript", tailRead.promise);
    other.report({ memoryHeldMib: 0 });
    await within("host-2's heartbeat to land during the removal", otherBeat.promise);
    second = world.fetch(world.owner, "DELETE", `/v1/hosts/${host.hostId}`);
    await within("the second removal to reach the tenant", secondForgets.promise);
  } finally {
    tail.resolve();
  }
  assert.deepEqual([(await first).status, (await second).status].sort(), [204, 404]);

  const placed = await other.next("TurnOffer");
  assert.equal(placed.turnId, held);
  assert.deepEqual(
    placed.snapshots.map((snapshot) => snapshot.snapshotSeq),
    [1],
  );
  assert.deepEqual(failuresAtOffer, [["NotAnswered"]]);
  assert.deepEqual(
    snapshotIds.map(
      (snapshotId) =>
        world.tenantSql().exec("SELECT reason FROM snapshot_failures WHERE snapshot_id = ?", snapshotId).toArray()
          .length,
    ),
    snapshotIds.map(() => 1),
  );
  assert.deepEqual(failures(world, offer.turnId), { events: 1, rows: 1 });
  assert.deepEqual(failures(world, unsaved.turnId), { events: 1, rows: 1 });
  const unstored = await readTurn(world, unsaved.turnId);
  assert.equal(unstored.state === "Failed" && unstored.reason, "SnapshotNotStored");
  const revoked = await readTurn(world, offer.turnId);
  assert.equal(revoked.state === "Failed" && revoked.reason, "HostRevoked");
});

test("a turn offer paused in prepareOffer while its host is removed reaches no socket and fails once", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "host-1", { protocolVersion: 44 });
  const session = await world.startSession({ prompt: "leave a warm box", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await world.passes(RELEASE_CACHE_MS + 1);

  const channel = world.hostChannel(host.hostId) as unknown as {
    send(...args: unknown[]): Promise<string>;
    revoke(reason: string): Promise<void>;
  };
  const sends = t.mock.method(channel, "send");
  const revoke = channel.revoke.bind(channel);
  const channelRevoked = Promise.withResolvers<void>();
  t.mock.method(channel, "revoke", async (reason: string) => {
    await revoke(reason);
    channelRevoked.resolve();
  });
  const releaseRead = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const get = world.releases.get.bind(world.releases);
  t.mock.method(world.releases, "get", async (key: string) => {
    if (key === "current.json") {
      releaseRead.resolve();
      await held.promise;
    }
    return get(key);
  });
  const offers = host.received("TurnOffer").length;

  const sent = world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "offered while the host is removed" }),
  );
  let removed: Promise<Response> | undefined;
  try {
    await within("prepareOffer to read the release", releaseRead.promise);
    removed = world.fetch(world.owner, "DELETE", `/v1/hosts/${host.hostId}`);
    await within("the removal to revoke the host channel", channelRevoked.promise);
  } finally {
    held.resolve();
  }
  assert.equal((await removed).status, 204);
  const turn = TurnSchema.parse(await (await sent).json());
  await world.settle();

  assert.deepEqual(await Promise.all(sends.mock.calls.map((call) => call.result)), ["Offline"]);
  assert.equal(host.received("TurnOffer").length, offers);
  assert.equal((await readTurn(world, turn.turnId)).state, "Failed");
  assert.deepEqual(failures(world, turn.turnId), { events: 1, rows: 1 });
});

test("a removed host's reconnect closes Revoked, and a frame sent on it is never handled", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { hostId, key } = await world.enrol(world.owner, "host-1");
  const host = await world.connect(hostId, key, { protocolVersion: 44 });
  host.quiet();
  const removed = await world.fetch(world.owner, "DELETE", `/v1/hosts/${hostId}`);
  assert.equal(removed.status, 204, await removed.clone().text());
  assert.equal((await host.closed()).code, CloseCode.Revoked);
  const channel = world.hostChannel(hostId) as unknown as { webSocketMessage(...args: unknown[]): Promise<void> };
  const handled = t.mock.method(channel, "webSocketMessage");

  const socket = openSocket(`${world.origin.replace(/^http/, "ws")}/v1/hosts/${hostId}/channel`);
  const sent = new Promise<Error | null>((resolve) => {
    socket.on("open", () => socket.send(JSON.stringify({ type: "Heartbeat" }), (error) => resolve(error ?? null)));
  });
  const closed = new Promise<number>((resolve) => {
    socket.on("close", (code) => resolve(code));
  });
  assert.equal(await within("the frame sent when the socket opened", sent), null);
  assert.equal(await within("the reconnect to close", closed), CloseCode.Revoked);
  await world.settle();
  assert.equal(handled.mock.callCount(), 0);
});

test("a malformed or overlong host id answers 400 with a fixed detail", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  for (const id of ["%E0%A4%A", "x".repeat(65)]) {
    const removed = await world.fetch(world.owner, "DELETE", `/v1/hosts/${id}`);
    assert.equal(removed.status, 400, id);
    const problem = ProblemSchema.parse(await removed.json());
    assert.deepEqual([problem.code, problem.detail], ["InvalidRequest", "the host id is not a valid host id"]);
  }
});

test("removing a host an interrupted revoke left Revoked closes its still open channel and forgets its usage first", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: 44 });
  host.quiet();
  const marked = await world.db
    .prepare("UPDATE hosts SET state = 'Revoked', updated_at = updated_at + 1 WHERE host_id = ?")
    .bind(host.hostId)
    .run();
  assert.equal(marked.meta.changes, 1);
  assert.deepEqual(await listed(world, "/v1/hosts/usage", host.hostId), [host.hostId]);

  const removed = await world.fetch(world.owner, "DELETE", `/v1/hosts/${host.hostId}`);
  assert.equal(removed.status, 204, await removed.clone().text());
  assert.equal((await host.closed()).code, CloseCode.Revoked);
  assert.equal(centralRows(world, host.hostId), 0);
  assert.deepEqual(await listed(world, "/v1/hosts", host.hostId), []);
  assert.deepEqual(world.tenantSql().exec("SELECT host_id FROM host_reports").toArray(), []);
});
