import assert from "node:assert/strict";
import { test } from "node:test";
import { ChannelProtocol } from "@tumpel/schemas";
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

test(`a channel ${ChannelProtocol.Version} host that reconnects is welcomed with its warm box and its running turn, and none fails at Hello`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, warm, running } = await holdingTwo(world, ChannelProtocol.Version);

  const back = await world.reconnect(host, { carried: { ...host.carried(), turns: [] } });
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
        boxRetention: "Auto",
        idleSeconds: running.idleSeconds,
        snapshotCurrent: true,
        turnId: running.turnId,
        cancelPending: false,
      },
    ].toSorted((a, b) => a.sessionId.localeCompare(b.sessionId)),
  );
  const deadline = holds.find((hold) => hold.turn !== undefined)?.turn?.deadline ?? assert.fail("no running hold");
  assert.ok(Date.parse(deadline) > Date.now(), `the deadline ${deadline} is in the future`);
  assert.equal((await world.turn(running.turnId)).state, "Running");
});

test(`the first heartbeat after a channel ${ChannelProtocol.Version} Welcome fails a turn whose box it leaves out BoxLost`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, warm, running } = await holdingTwo(world, ChannelProtocol.Version);
  const back = await world.reconnect(host, { carried: { ...host.carried(), turns: [] } });
  back.quiet();

  await back.beats({ heldTurnIds: [], heldSessionIds: [warm.sessionId] });

  assert.equal(reasonOf(await world.turn(running.turnId)), "BoxLost");
  assert.equal((await world.turn(warm.turnId)).state, "Completed");
});

test(`the first heartbeat after a channel ${ChannelProtocol.Version} Welcome fails a turn it leaves out HostDropped when it names the box`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, warm, running } = await holdingTwo(world, ChannelProtocol.Version);
  const back = await world.reconnect(host, { carried: { ...host.carried(), turns: [] } });
  back.quiet();

  await back.beats({ heldTurnIds: [], heldSessionIds: [warm.sessionId, running.sessionId] });

  assert.equal(reasonOf(await world.turn(running.turnId)), "HostDropped");
});

test(`a heartbeat queued on the replaced connection leaves the first heartbeat of the new channel ${ChannelProtocol.Version} connection to judge`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, warm, running } = await holdingTwo(world, ChannelProtocol.Version);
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

test(`a channel ${ChannelProtocol.Version} Welcome names a cancelled turn the host has not answered as a pending cancel`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, running } = await holdingTwo(world, ChannelProtocol.Version);
  await world.call("stopSession", {
    tenantId: TENANT_ID,
    sessionId: running.sessionId,
    cancelledBy: "person",
    now: Date.now(),
  });
  await host.beats();

  const back = await world.reconnect(host, { carried: { ...host.carried(), turns: [] } });
  back.quiet();

  const hold = back.holdsWelcomed()?.find(({ sessionId }) => sessionId === running.sessionId);
  assert.equal(hold?.turn?.turnId, running.turnId);
  assert.equal(hold?.turn?.cancelPending, true);
});

test(`a later heartbeat on channel ${ChannelProtocol.Version} fails a turn it leaves out HostDropped, box or not`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, warm, running } = await holdingTwo(world, ChannelProtocol.Version);
  const back = await world.reconnect(host, { carried: { ...host.carried(), turns: [] } });
  back.quiet();
  await back.beats({ heldTurnIds: [running.turnId], heldSessionIds: [warm.sessionId, running.sessionId] });

  await back.beats({ heldTurnIds: [], heldSessionIds: [warm.sessionId] });

  assert.equal(reasonOf(await world.turn(running.turnId)), "HostDropped");
});

test(`a channel ${ChannelProtocol.Oldest} host that reconnects gets a Welcome without holds and its Hello judges its turns`, async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { host, running } = await holdingTwo(world, ChannelProtocol.Oldest);

  const back = await world.reconnect(host, { carried: { ...host.carried(), turns: [] } });
  back.quiet();

  assert.equal(back.welcomedVersion(), ChannelProtocol.Oldest);
  assert.equal(back.holdsWelcomed(), undefined);
  assert.equal(reasonOf(await world.turn(running.turnId)), "HostDropped");
});
