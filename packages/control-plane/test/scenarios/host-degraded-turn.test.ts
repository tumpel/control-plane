import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { type Host, type TurnOffer, UNMETERED, World } from "./harness/world.ts";

const degraded = async (host: Host, offer: TurnOffer): Promise<void> => {
  await host.says({
    type: "TurnFailed",
    turnId: offer.turnId,
    reason: "HostDegraded",
    detail: "this host ran short of memory",
    failedAt: new Date().toISOString(),
  });
};

for (const start of ["cold", "warm"] as const) {
  test(`a ${start} turn the only host refuses HostDegraded stays Offered and runs after the Healthy heartbeat`, async (t) => {
    const world = await World.open({ limits: UNMETERED });
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1");
    host.quiet();
    const { sessionId } = await world.startSession({ prompt: "start the box", tags: [], boxRetention: "Warm" });
    let offer = host.takeOffer();
    if (start === "warm") {
      await host.claims(offer);
      await host.finishes(offer);
      await world.sendTurn(sessionId, "use the warm box");
      offer = host.takeOffer();
    }

    await degraded(host, offer);

    const refused = await world.turn(offer.turnId);
    assert.equal(refused.state, "Offered");
    assert.equal((await world.session(sessionId)).state, start === "warm" ? "Idle" : "Stopped");
    const heartbeat = (health: string) => ({
      type: "Heartbeat",
      sentAt: new Date(Date.now()).toISOString(),
      usage: DEFAULT_USAGE,
      diskAvailableMib: 500_000,
      diskFloorMib: 16_384,
      ...host.holding(),
      ack: host.carried().received,
      telemetry: { instruments: [], samples: [], turns: [] },
      health,
    });
    host.raw(heartbeat("RateLimited"));
    await world.settle();
    assert.equal(host.received("TurnOffer").length, 0);
    host.raw(heartbeat("Healthy"));
    await world.settle();
    const again = host.takeOffer();
    assert.equal(again.turnId, offer.turnId);
    await host.claims(again);
    assert.equal((await world.turn(offer.turnId)).state, "Running");
  });
}

test("a waiting turn the host refuses while it stops the running turn HostDegraded is offered again after BoxGone", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1");
  host.quiet();
  const { sessionId } = await world.startSession({ prompt: "fill the memory", tags: [] });
  const running = host.takeOffer();
  await host.claims(running);
  const waiting = await world.sendTurn(sessionId, "wait for the box");

  await degraded(host, running);
  const refused = host.takeOffer();
  assert.equal(refused.turnId, waiting.turnId);
  await degraded(host, refused);

  assert.equal((await world.turn(running.turnId)).state, "Failed");
  assert.equal((await world.turn(waiting.turnId)).state, "Offered");
  assert.equal(host.received("TurnOffer").length, 0);
  await host.dropsIdleBox(running);
  const again = host.takeOffer();
  assert.equal(again.turnId, waiting.turnId);
  assert.notEqual(again.boxId, running.boxId);
  await host.claims(again);
  assert.equal((await world.turn(waiting.turnId)).state, "Running");
});

test("a refused turn with an unheld heartbeat before the refusal stays Offered after the next heartbeat", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1");
  host.quiet();
  await world.startSession({ prompt: "start the box", tags: [], boxRetention: "Warm" });
  const offer = host.takeOffer();

  await host.beats({ heldTurnIds: [] });
  await degraded(host, offer);
  await host.beats({ heldTurnIds: [] });

  assert.equal((await world.turn(offer.turnId)).state, "Offered");
});

test("a Deteriorated host gets no offer and its warm turn waits until the Healthy heartbeat", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1");
  host.quiet();
  const { sessionId } = await world.startSession({ prompt: "start the box", tags: [], boxRetention: "Warm" });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  const heartbeat = (health: string) => ({
    type: "Heartbeat",
    sentAt: new Date(Date.now()).toISOString(),
    usage: DEFAULT_USAGE,
    diskAvailableMib: 500_000,
    diskFloorMib: 16_384,
    ...host.holding(),
    ack: host.carried().received,
    telemetry: { instruments: [], samples: [], turns: [] },
    health,
  });
  host.raw(heartbeat("Deteriorated"));
  await world.settle();

  const waiting = await world.sendTurn(sessionId, "use the warm box");

  assert.equal(host.received("TurnOffer").length, 0);
  assert.equal((await world.turn(waiting.turnId)).state, "Offered");
  assert.equal((await world.session(sessionId)).state, "Idle");
  host.raw(heartbeat("Healthy"));
  await world.settle();
  const offer = host.takeOffer();
  assert.equal(offer.turnId, waiting.turnId);
  assert.equal(offer.boxId, first.boxId);
});

test("heartbeats from a Deteriorated host never commit its warm turn, and the Healthy heartbeat places it", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1");
  host.quiet();
  const { sessionId } = await world.startSession({ prompt: "start the box", tags: [], boxRetention: "Warm" });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  const heartbeat = (health: string) => ({
    type: "Heartbeat",
    sentAt: new Date(Date.now()).toISOString(),
    usage: DEFAULT_USAGE,
    diskAvailableMib: 500_000,
    diskFloorMib: 16_384,
    ...host.holding(),
    ack: host.carried().received,
    telemetry: { instruments: [], samples: [], turns: [] },
    health,
  });
  host.raw(heartbeat("Deteriorated"));
  await world.settle();
  const waiting = await world.sendTurn(sessionId, "use the warm box");
  const before = await world.session(sessionId);

  for (let beat = 0; beat < 3; beat++) {
    await world.tick(1_000);
    host.raw(heartbeat("Deteriorated"));
    await world.settle();
  }

  const after = await world.session(sessionId);
  assert.equal(after.state, "Idle");
  assert.equal(after.updatedAt, before.updatedAt);
  assert.equal(host.received("TurnOffer").length, 0);
  host.raw(heartbeat("Healthy"));
  await world.settle();
  const offer = host.takeOffer();
  assert.equal(offer.turnId, waiting.turnId);
  await host.claims(offer);
  assert.equal((await world.turn(waiting.turnId)).state, "Running");
});
