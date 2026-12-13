import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxMemoryLimit, StartSessionResultSchema, TurnSchema } from "@tumpel/schemas";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";

const BOX = BoxMemoryLimit.DefaultMib;

const pause = async (world: World, hostId: string): Promise<void> => {
  const patched = await world.fetch(world.owner, "PATCH", `/v1/hosts/${hostId}`, '{"placement":"Paused"}');
  assert.equal(patched.status, 200, await patched.clone().text());
};

test("a send to a stopped session whose only fitting host is paused is held, even while another host is under pressure", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const paused = await world.hostOnline("paused");
  const session = await world.startSession({ prompt: "start work", tags: [] });
  const first = paused.takeOffer();
  await paused.claims(first);
  await paused.finishes(first);
  await paused.dropsIdleBox(first);
  assert.equal((await world.session(session.sessionId)).state, "Stopped");
  const pressed = await world.hostOnline("pressed");
  await pressed.reports({ memoryAvailableMib: 4095 });
  await pause(world, paused.hostId);

  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/sessions/${session.sessionId}/turns`,
    JSON.stringify({ prompt: "continue work" }),
  );
  assert.equal(sent.status, 200, await sent.clone().text());
  assert.equal(TurnSchema.parse(await sent.json()).state, "Offered");
  await world.passes(60_000);
  assert.equal(paused.holds("TurnOffer"), false);
  assert.equal(pressed.holds("TurnOffer"), false);
});

test("a pause queues a new start, while the host's running turn finishes and a send already waiting there for room starts there", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const paused = await world.online(world.owner, "paused", { usage: { ...DEFAULT_USAGE, memoryBudgetMib: 2 * BOX } });
  await world.startSession({ prompt: "keep running", tags: [] });
  const running = paused.takeOffer();
  await paused.claims(running);
  const cold = await world.startSession({ prompt: "leave a stopped session", tags: [] });
  const coldOffer = paused.takeOffer();
  await paused.claims(coldOffer);
  await paused.finishes(coldOffer);
  await paused.dropsIdleBox(coldOffer);
  await world.startSession({ prompt: "leave an idle box", tags: [] });
  const idle = paused.takeOffer();
  await paused.claims(idle);
  await paused.finishes(idle);
  await paused.reports({ memoryHeldMib: 2 * BOX });
  const waiting = await world.sendTurn(cold.sessionId, "wait for room");
  assert.equal((await world.session(idle.sessionId)).state, "Stopping");
  assert.equal(paused.holds("TurnOffer"), false);

  await pause(world, paused.hostId);
  const late = StartSessionResultSchema.parse(
    await world.tryStartSession({ prompt: "start after the pause", tags: [] }),
  );
  assert.equal(late.started.kind, "Started", JSON.stringify(late));
  const queued = late.started.kind === "Started" ? late.started.started.session : undefined;
  assert.equal(queued?.state, "Queued");

  await paused.finishes(running);
  assert.equal((await world.turn(running.turnId)).state, "Completed");
  await paused.dropsIdleBox(idle);
  await paused.reports({ memoryHeldMib: BOX });
  const offered = paused.takeOffer();
  assert.equal(offered.turnId, waiting.turnId);
  await paused.claims(offered);
  await paused.finishes(offered);
  assert.equal((await world.turn(offered.turnId)).state, "Completed");

  await paused.reports({ memoryBudgetMib: 4 * BOX, memoryHeldMib: 2 * BOX });
  assert.equal((await world.session(queued?.sessionId ?? "")).state, "Queued");
  assert.equal(paused.holds("TurnOffer"), false);
});
