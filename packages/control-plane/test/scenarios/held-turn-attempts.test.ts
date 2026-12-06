import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxMemoryLimit } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";
import { startBox } from "./signal-fixtures.ts";

const BOX = BoxMemoryLimit.DefaultMib;
const FULL = DEFAULT_USAGE.memoryBudgetMib;

test("two capacity events at once place one held turn once", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const first = await world.hostOnline("host-1");
  const second = await world.hostOnline("host-2");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const started = first.holds("TurnOffer") ? first : second;
  const offer = started.takeOffer();
  await started.claims(offer);
  await started.finishes(offer);
  await started.dropsIdleBox(offer);
  first.report({ memoryHeldMib: FULL });
  second.report({ memoryHeldMib: FULL });
  await world.settle();
  const held = await world.sendTurn(session.sessionId, "continue work");
  assert.equal(first.holds("TurnOffer") || second.holds("TurnOffer"), false);

  first.report({ memoryHeldMib: 0 });
  second.report({ memoryHeldMib: 0 });
  await world.settle();

  const offers = [first, second].filter((host) => host.holds("TurnOffer")).map((host) => host.takeOffer());
  assert.deepEqual(
    offers.map(({ turnId }) => turnId),
    [held.turnId],
  );
  assert.equal(first.holds("TurnOffer") || second.holds("TurnOffer"), false);
});

test("a drain dispatching one held turn never reserves room a second drain took for another", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const other = await world.hostOnline("host-2");
  other.report({ memoryHeldMib: FULL });
  await world.settle();
  const sessions = [];
  for (const prompt of ["start one", "start two", "start three"]) {
    const session = await world.startSession({ prompt, tags: [] });
    const offer = host.takeOffer();
    await host.claims(offer);
    await host.finishes(offer);
    await host.dropsIdleBox(offer);
    sessions.push(session);
  }
  const personaId = sessions[0]?.personaId;
  assert.ok(personaId);
  for (const prompt of ["hold one box", "hold another box"]) {
    const warm = await startBox(world, host, personaId, prompt, "Warm");
    await host.finishes(warm.offer);
  }
  host.report({ memoryBudgetMib: 2 * BOX });
  await world.settle();
  const held: string[] = [];
  for (const session of sessions) held.push((await world.sendTurn(session.sessionId, "continue work")).turnId);
  const [first, second, third] = held;
  assert.ok(first !== undefined && second !== undefined && third !== undefined);
  assert.equal(host.holds("TurnOffer") || other.holds("TurnOffer"), false);
  const channel = world.hostChannel(host.hostId);
  const send = channel.send;
  const dispatching = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.mock.method(channel, "send", async function (this: typeof channel, message: Parameters<typeof send>[0]) {
    if (message.type === "TurnOffer" && message.turnId === first) {
      dispatching.resolve();
      await release.promise;
    }
    return send.call(this, message);
  });

  host.report({ memoryBudgetMib: 4 * BOX });
  await dispatching.promise;
  other.report({ memoryHeldMib: FULL - 1 });
  await host.arrives("TurnOffer");
  release.resolve();
  await world.settle();

  const offered = host.received("TurnOffer").map((offer) => ("turnId" in offer ? offer.turnId : null));
  assert.deepEqual(offered.toSorted(), [first, second].toSorted());
  assert.equal(other.holds("TurnOffer"), false);
  assert.equal((await world.turn(third)).state, "Offered");
});

test("a dispatch answering Degraded requeues the held turn and places it on a second host in the same drain", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const degraded = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const offer = degraded.takeOffer();
  await degraded.claims(offer);
  await degraded.finishes(offer);
  await degraded.dropsIdleBox(offer);
  const taking = await world.hostOnline("host-2");
  degraded.report({ memoryHeldMib: FULL });
  taking.report({ memoryHeldMib: FULL });
  await world.settle();
  const held = await world.sendTurn(session.sessionId, "continue work");
  const channel = world.hostChannel(degraded.hostId);
  const send = channel.send;
  const refused: string[] = [];
  t.mock.method(channel, "send", function (this: typeof channel, message: Parameters<typeof send>[0]) {
    if (message.type !== "TurnOffer") return send.call(this, message);
    refused.push(message.turnId);
    return Promise.resolve("Degraded");
  });

  degraded.report({ memoryHeldMib: 0 });
  await world.settle();
  assert.deepEqual(refused, [held.turnId]);
  assert.equal((await world.turn(held.turnId)).state, "Offered");
  assert.equal(taking.holds("TurnOffer"), false);

  taking.report({ memoryHeldMib: 0 });
  await taking.arrives("TurnOffer");
  const placed = taking.takeOffer();
  assert.deepEqual(refused, [held.turnId, held.turnId]);
  assert.equal(placed.turnId, held.turnId);
  assert.notEqual(placed.boxId, offer.boxId);
  await taking.claims(placed);
  assert.equal((await world.turn(held.turnId)).state, "Running");
});
