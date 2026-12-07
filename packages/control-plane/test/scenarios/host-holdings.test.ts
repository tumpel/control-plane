import assert from "node:assert/strict";
import { test } from "node:test";
import { ChannelProtocol, ClaudeSetupSchema, HostSchema, SecretSetSchema } from "@tumpel/schemas";
import { CHANNEL_PROTOCOL_NEWEST } from "../../src/channel/protocol.ts";
import { flight } from "./harness/runtime.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { type Host, SETTINGS, TENANT_ID, type TurnOffer, World } from "./harness/world.ts";

const GRACE_MS = SETTINGS.heartbeatDeadlineSeconds * 1000;

const reasonOf = (turn: { state: string; reason?: string }): string | null =>
  turn.state === "Failed" ? (turn.reason ?? null) : null;

const running = async (world: World, host: Host): Promise<TurnOffer> => {
  await world.startSession({ prompt: "run while the host reports", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  return offer;
};

const quietHost = async (
  world: World,
  options: { protocolVersion?: number; channelProtocolOldest?: number } = {},
): Promise<Host> => {
  await world.holdsAgentCredentials();
  const host = await world.online(world.owner, "host-1", options);
  host.quiet();
  return host;
};

const presence = async (world: World, hostId: string): Promise<string> => {
  const response = await world.fetch(world.owner, "GET", `/v1/hosts/${hostId}`);
  assert.equal(response.status, 200);
  return HostSchema.parse(await response.json()).presence;
};

test("a heartbeat that does not name a running turn fails it HostDropped", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world);
  const offer = await running(world, host);

  await host.beats({ heldTurnIds: [] });

  assert.equal(reasonOf(await world.turn(offer.turnId)), "HostDropped");
});

test("a heartbeat that leaves out a finished turn whose snapshot is still in flight leaves it to the snapshot", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world);
  const offer = await running(world, host);
  await host.completes(offer);

  await host.beats({ heldTurnIds: [], heldSessionIds: [offer.sessionId] });
  await host.answersSnapshot(offer.sessionId);

  assert.equal((await world.turn(offer.turnId)).state, "Completed");
});

test("an offered turn survives one heartbeat that does not name it and is requeued and placed on a new box after the second", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world);
  await world.startSession({ prompt: "wait for the claim", tags: [] });
  const lost = host.takeOffer();
  await host.beats();

  await host.beats({ heldTurnIds: [], heldSessionIds: [] });
  assert.equal((await world.turn(lost.turnId)).state, "Offered");
  assert.equal(host.holds("TurnOffer"), false);

  await host.beats({ heldTurnIds: [], heldSessionIds: [] });
  const again = host.takeOffer();
  assert.deepEqual([again.sessionId, again.turnId], [lost.sessionId, lost.turnId]);
  assert.notEqual(again.boxId, lost.boxId);
  await host.claims(again);
  assert.equal((await world.turn(lost.turnId)).state, "Running");
});

test("a follow-up to an Idle session that two heartbeats leave out is offered again on the same warm box and runs", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world);
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  assert.equal((await world.session(session.sessionId)).state, "Idle");
  await world.sendTurn(session.sessionId, "continue on the warm box");
  const lost = host.takeOffer();
  assert.equal(lost.boxId, first.boxId);

  await host.beats({ heldTurnIds: [], heldSessionIds: [session.sessionId] });
  await host.beats({ heldTurnIds: [], heldSessionIds: [session.sessionId] });
  assert.equal(host.holds("BoxDiscard"), false);
  const again = host.takeOffer();
  assert.deepEqual([again.turnId, again.boxId], [lost.turnId, first.boxId]);
  await host.claims(again);
  assert.equal((await world.turn(lost.turnId)).state, "Running");
});

test("a turn placed on a new box that two heartbeats leave out goes back to Stopped though the host still names its session", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world);
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);
  assert.equal((await world.session(session.sessionId)).state, "Stopped");
  await world.sendTurn(session.sessionId, "resume on a new box");
  const lost = host.takeOffer();
  assert.notEqual(lost.boxId, first.boxId);

  await host.beats({ heldTurnIds: [], heldSessionIds: [session.sessionId] });
  await host.beats({ heldTurnIds: [], heldSessionIds: [session.sessionId] });
  const again = host.takeOffer();
  assert.equal(again.turnId, lost.turnId);
  assert.notEqual(again.boxId, lost.boxId);
});

test("an attempt committed before a tenant restart whose offer never reached the host is placed after only unchanged idle heartbeats", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const revoked = await world.online(world.owner, "host-1");
  revoked.quiet();
  await world.startSession({ prompt: "wait for the claim", tags: [] });
  const unclaimed = revoked.takeOffer();
  const host = await world.online(world.owner, "host-2");
  host.quiet();
  await host.beats();
  await host.beats();
  const held = world.holdTenantCall("prepareOffer");
  const lost = held.reached.then(() => held.fail(new Error("the tenant restarted before it prepared the offer")));
  const revoke = await world.fetch(world.owner, "POST", `/v1/hosts/${revoked.hostId}/revoke`);
  await lost;
  assert.equal(revoke.status, 500);
  assert.deepEqual(flight.faults.splice(0).map(String), ["Error: the tenant restarted before it prepared the offer"]);
  await world.restartTenant();
  assert.equal((await world.turn(unclaimed.turnId)).state, "Offered");
  assert.equal(host.holds("TurnOffer"), false);

  await host.beats();
  await host.beats();
  const again = host.takeOffer();
  assert.equal(again.turnId, unclaimed.turnId);
  await host.claims(again);
  assert.equal((await world.turn(unclaimed.turnId)).state, "Running");
});

test("a send to an Idle session committed before a tenant restart whose offer never reached the host runs on its warm box after only unchanged idle heartbeats", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world);
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  assert.equal((await world.session(session.sessionId)).state, "Idle");
  const idle = { heldTurnIds: [], heldSessionIds: [session.sessionId] };
  await host.beats(idle);
  await host.beats(idle);
  const held = world.holdTenantCall("prepareOffer");
  const lost = held.reached.then(() => held.fail(new Error("the tenant restarted before it prepared the offer")));
  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "continue on the warm box" }),
  );
  await lost;
  assert.equal(sent.status, 500);
  assert.deepEqual(flight.faults.splice(0).map(String), ["Error: the tenant restarted before it prepared the offer"]);
  await world.restartTenant();
  assert.equal(host.holds("TurnOffer"), false);

  await host.beats(idle);
  await host.beats(idle);
  const again = host.takeOffer();
  assert.equal(again.sessionId, session.sessionId);
  assert.equal(again.boxId, first.boxId);
  await host.claims(again);
  assert.equal((await world.turn(again.turnId)).state, "Running");
});

test("a beat the tenant handles between a send's first wake and its commit leaves two beats after the commit, and the lost offer runs on its warm box", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world);
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.beats();
  await host.beats();
  const raised = world.holdHostReply("raiseWake");
  const beaten = raised.reached.then(async () => {
    await host.reports({});
    raised.release();
  });
  const held = world.holdTenantCall("prepareOffer");
  const lost = held.reached.then(() => held.fail(new Error("the tenant restarted before it prepared the offer")));
  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "continue on the warm box" }),
  );
  await beaten;
  await lost;
  assert.equal(sent.status, 500);
  assert.deepEqual(flight.faults.splice(0).map(String), ["Error: the tenant restarted before it prepared the offer"]);
  await world.restartTenant();
  assert.equal(host.holds("TurnOffer"), false);

  await host.beats();
  await host.beats();
  const again = host.takeOffer();
  assert.deepEqual([again.sessionId, again.boxId], [session.sessionId, first.boxId]);
  await host.claims(again);
  assert.equal((await world.turn(again.turnId)).state, "Running");
});

test("an unacknowledged offer stays Offered until two heartbeats leave it out after acknowledgment, then is offered again", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world);
  const ack = host.carried().received;
  await world.startSession({ prompt: "wait for the claim", tags: [] });
  const { turnId } = host.takeOffer();

  for (let beat = 1; beat <= 3; beat++) {
    host.raw({
      type: "Heartbeat",
      sentAt: new Date().toISOString(),
      usage: DEFAULT_USAGE,
      heldTurnIds: [],
      heldSessionIds: host.holding().heldSessionIds,
      heldClaudeSetupIds: [],
      ack,
      telemetry: { instruments: [], samples: [], turns: [] },
    });
    await world.settle();
    assert.equal((await world.turn(turnId)).state, "Offered", `heartbeat ${beat} before acknowledgment`);
  }

  await host.beats({ heldTurnIds: [] });
  assert.equal((await world.turn(turnId)).state, "Offered");
  assert.equal(host.holds("TurnOffer"), false);

  await host.beats({ heldTurnIds: [] });
  assert.equal(host.takeOffer().turnId, turnId);
});

test("a heartbeat that names an offered turn again resets its grace", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world);
  await world.startSession({ prompt: "wait for the claim", tags: [] });
  const { turnId } = host.takeOffer();

  await host.beats({ heldTurnIds: [] });
  await host.beats({ heldTurnIds: [turnId] });
  await host.beats({ heldTurnIds: [] });

  assert.equal((await world.turn(turnId)).state, "Offered");
});

test("a heartbeat that does not name the session of a pending snapshot fails the snapshot and its turn SnapshotNotStored", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world);
  const offer = await running(world, host);
  await host.completes(offer);
  host.take("SnapshotRequest");

  await host.beats({ heldTurnIds: [], heldSessionIds: [offer.sessionId] });
  assert.equal((await world.turn(offer.turnId)).state, "Running");

  await host.beats({ heldTurnIds: [], heldSessionIds: [] });
  assert.equal(reasonOf(await world.turn(offer.turnId)), "SnapshotNotStored");
});

test("a heartbeat that does not name a live Claude setup fails it", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.quiet();
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({ name: "setup", secrets: [] }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const { secretSetId } = SecretSetSchema.parse(await created.json());
  const started = await world.fetch(world.owner, "POST", "/v1/claude-setups", JSON.stringify({ secretSetId }));
  assert.equal(started.status, 200, await started.clone().text());
  const { claudeSetupId } = ClaudeSetupSchema.parse(await started.json());
  host.take("ClaudeSetupBoxOffer");
  await host.says({
    type: "ClaudeSetupBoxUrl",
    claudeSetupId,
    signInUrl: "https://claude.ai/oauth/authorize?state=held",
  });
  const setup = async () => {
    const read = await world.fetch(world.owner, "GET", `/v1/claude-setups/${claudeSetupId}`);
    assert.equal(read.status, 200);
    return ClaudeSetupSchema.parse(await read.json()).status;
  };

  await host.beats({ heldClaudeSetupIds: [claudeSetupId] });
  assert.equal((await setup()).state, "AwaitingCode");

  await host.beats({ heldClaudeSetupIds: [] });
  const failed = await setup();
  assert.equal(failed.state === "Failed" ? failed.reason : failed.state, "NoHostOnline");
});

test("revoking a host fails its running turn HostRevoked", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world);
  const offer = await running(world, host);

  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200);

  assert.equal(reasonOf(await world.turn(offer.turnId)), "HostRevoked");
});

test("a Hello that does not name a running turn fails it HostDropped", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world);
  const offer = await running(world, host);

  const back = await world.reconnect(host, { carried: { ...host.carried(), turns: [] } });
  await world.settle();
  back.quiet();

  assert.equal(reasonOf(await world.turn(offer.turnId)), "HostDropped");
});

test("a Hello never fails an offered turn, however often it leaves the turn out", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world);
  await world.startSession({ prompt: "wait for the claim", tags: [] });
  const { turnId } = host.takeOffer();

  const once = await world.reconnect(host, { carried: { ...host.carried(), turns: [] } });
  once.quiet();
  const twice = await world.reconnect(once, { carried: { ...once.carried(), turns: [] } });
  twice.quiet();

  assert.equal((await world.turn(turnId)).state, "Offered");
});

test(`a channel ${ChannelProtocol.Oldest} host connects and its heartbeats judge its turns`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world, {
    protocolVersion: ChannelProtocol.Oldest,
    channelProtocolOldest: ChannelProtocol.Oldest,
  });
  assert.equal(host.welcomedVersion(), ChannelProtocol.Oldest);
  const offer = await running(world, host);

  await host.beats();
  assert.equal((await world.turn(offer.turnId)).state, "Running");

  await host.beats({ heldTurnIds: [] });
  assert.equal(reasonOf(await world.turn(offer.turnId)), "HostDropped");
});

test(`a channel ${CHANNEL_PROTOCOL_NEWEST} Hello is welcomed on ${CHANNEL_PROTOCOL_NEWEST}, the newest this control plane speaks`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world, { protocolVersion: CHANNEL_PROTOCOL_NEWEST });

  assert.equal(host.welcomedVersion(), CHANNEL_PROTOCOL_NEWEST);
  await host.beats();
  assert.equal(host.closure(), null);
});

test("a host reads Online within the grace of its last report, Degraded after, and Offline once revoked", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world);
  await host.beats();

  await world.passes(GRACE_MS - 1_000);
  assert.equal(await presence(world, host.hostId), "Online");

  await world.passes(2_000);
  assert.equal(await presence(world, host.hostId), "Degraded");

  await host.beats();
  assert.equal(await presence(world, host.hostId), "Online");

  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${host.hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200);
  assert.equal(await presence(world, host.hostId), "Offline");
});

test("the tenant reports Unknown for a running session and turn until their Degraded host reports again", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world);
  const offer = await running(world, host);
  await host.beats({ heldTurnIds: [offer.turnId] });
  const rows = world.tenantRowsWritten();

  await world.passes(GRACE_MS + 1_000);

  const session = await world.session(offer.sessionId);
  assert.equal(session.state, "Unknown");
  assert.equal(session.lastTurn.state, "Unknown");
  assert.equal((await world.turn(offer.turnId)).state, "Unknown");
  assert.equal(world.tenantRowsWritten(), rows + 1);

  await host.beats({ heldTurnIds: [offer.turnId] });
  assert.equal((await world.session(offer.sessionId)).state, "Running");
  assert.equal((await world.turn(offer.turnId)).state, "Running");
});

test("an idle heartbeat reads sessions and turns only through their indexes, however many sessions the tenant archived", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await quietHost(world);
  for (let at = 0; at < 3; at++) {
    const offer = await running(world, host);
    await host.finishes(offer);
    await world.call("archiveSession", { tenantId: TENANT_ID, sessionId: offer.sessionId, now: Date.now() });
  }
  await host.beats({ heldTurnIds: [], heldSessionIds: [] });
  const sql = world.tenantStorage(TENANT_ID).sql;
  const exec = sql.exec.bind(sql);
  const ran: { query: string; params: unknown[] }[] = [];
  sql.exec = (query: string, ...params: unknown[]) => {
    ran.push({ query, params });
    return exec(query, ...params);
  };
  t.after(() => {
    sql.exec = exec;
  });

  await host.beats({ heldTurnIds: [], heldSessionIds: [] });

  const scans = ran.flatMap(({ query, params }) =>
    sql.db
      .prepare(`EXPLAIN QUERY PLAN ${query}`)
      .all(...(params as (string | number | null)[]))
      .map((row) => String(row.detail))
      .filter((detail) => /^SCAN (sessions|turns|s|t)\b/.test(detail) && !detail.includes(" USING "))
      .map((detail) => `${detail} in ${query}`),
  );
  assert.ok(ran.length > 0, "the heartbeat ran no tenant statement");
  assert.deepEqual(scans, []);
});
