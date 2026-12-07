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

test("a running turn the host stops HostDegraded gets its snapshot first, and the waiting turn runs after BoxGone", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1");
  host.quiet();
  const { sessionId } = await world.startSession({ prompt: "fill the memory", tags: [] });
  const running = host.takeOffer();
  await host.claims(running);
  const waiting = await world.sendTurn(sessionId, "wait for the box");

  await degraded(host, running);

  const stopped = await world.turn(running.turnId);
  assert.equal(stopped.state === "Failed" ? stopped.reason : stopped.state, "HostDegraded");
  assert.equal((await world.turn(waiting.turnId)).state, "Offered");
  assert.equal(host.received("TurnOffer").length, 0);
  await host.answersSnapshot(sessionId);
  assert.equal((await world.session(sessionId)).state, "Idle");
  assert.equal(host.received("TurnOffer").length, 0);
  await host.dropsIdleBox(running);
  const next = await host.next("TurnOffer");
  assert.equal(next.turnId, waiting.turnId);
  assert.notEqual(next.boxId, running.boxId);
  assert.equal(next.snapshots?.length, 1);
});
