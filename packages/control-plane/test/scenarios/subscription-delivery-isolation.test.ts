import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { type Host, World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

const HEARTBEAT_MS = 10_000;
const UNDER_FLOOR = 4095;

test("a host send that breaks the socket leaves the caller and the delivery turn alone, and the reconnected host runs the same turn", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const personaId = await mcpPersona(world);
  const firstHost = await world.hostOnline("host-1");
  const crew = await startBox(world, firstHost, personaId, "build the work", "Warm");
  await firstHost.finishes(crew.offer);
  await world.tick(1000);
  const first = await startBox(world, firstHost, personaId, "plan the first work", "Warm");
  await firstHost.finishes(first.offer);
  const cold = await startBox(world, firstHost, personaId, "wait for room", "Auto", ["crew:x"]);
  await firstHost.finishes(cold.offer);
  await firstHost.dropsIdleBox(cold.offer);
  const pressure = async (host: Host, victim: { session: { sessionId: string }; offer: { boxId: string } }) => {
    host.report({ memoryAvailableMib: UNDER_FLOOR });
    await world.settle();
    assert.deepEqual(
      host.take("BoxSuspend"),
      { type: "BoxSuspend", sessionId: victim.session.sessionId, boxId: victim.offer.boxId },
      "memory pressure suspends the Idle box whose turn ended first, and no Foreman's",
    );
  };
  await pressure(firstHost, crew);
  const secondHost = await world.hostOnline("host-2");
  const spare = await startBox(world, secondHost, personaId, "end before the second work", "Warm");
  await secondHost.finishes(spare.offer);
  await world.tick(1000);
  const second = await startBox(world, secondHost, personaId, "plan the second work", "Warm");
  await secondHost.finishes(second.offer);
  await pressure(secondHost, spare);
  const pressed = await world.hostOnline("host-3");
  pressed.report({ memoryAvailableMib: UNDER_FLOOR });
  await world.settle();

  const subscription = {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["StartRefused", "CapacityAvailable"],
    crewTags: ["crew:x"],
  };
  const foremen = [
    { host: firstHost, boxId: first.offer.boxId, subscription: await world.subscribe(first.session, subscription) },
    { host: secondHost, boxId: second.offer.boxId, subscription: await world.subscribe(second.session, subscription) },
  ];
  const [a, b] = foremen.sort((left, right) => left.subscription.sessionId.localeCompare(right.subscription.sessionId));
  assert.ok(a && b);

  const broken: string[] = [];
  const socket = world.hostChannelSockets(a.host.hostId).find(({ readyState }) => readyState === 1);
  assert.ok(socket);
  const send = socket.send.bind(socket);
  const Envelope = z.object({ message: z.object({ type: z.string(), sessionId: z.string(), turnId: z.string() }) });
  t.mock.method(socket, "send", (data: string): void => {
    const sent = Envelope.safeParse(JSON.parse(data));
    if (
      sent.success &&
      sent.data.message.type === "TurnOffer" &&
      sent.data.message.sessionId === a.subscription.sessionId
    ) {
      broken.push(sent.data.message.turnId);
      socket.close(1011, "the connection broke");
      throw new Error("the injected WebSocket send failed");
    }
    send(data);
  });

  const refused = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${cold.session.sessionId}/turns`,
    JSON.stringify({ prompt: "build more work" }),
  );
  assert.equal(refused.status, 409, await refused.clone().text());
  await world.settle();
  const [turnId] = broken;
  assert.ok(turnId);
  assert.equal(broken.length, 1);
  assert.equal((await world.turn(turnId)).state, "Offered");
  assert.equal((await world.subscription(a.subscription.subscriptionId)).deliveryFailuresInARow, 0);

  const offered = b.host.takeOffer();
  assert.equal(offered.sessionId, b.subscription.sessionId);
  await b.host.claims(offered);
  assert.equal((await world.turn(offered.turnId)).state, "Running");

  const back = await world.reconnect(a.host);
  await world.passes(HEARTBEAT_MS);
  await world.passes(HEARTBEAT_MS);
  const replayed = back.takeOffer();
  assert.deepEqual([replayed.sessionId, replayed.turnId, replayed.boxId], [a.subscription.sessionId, turnId, a.boxId]);
  await back.claims(replayed);
  assert.equal((await world.turn(turnId)).state, "Running");
  assert.equal((await world.subscription(a.subscription.subscriptionId)).state, "Active");
});
