import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionPageSchema } from "@tumpel/session-list-schemas";
import type { z } from "zod";
import { SETTINGS, World } from "./harness/world.ts";
import { tool } from "./trigger-fixtures.ts";

const GRACE_MS = SETTINGS.heartbeatDeadlineSeconds * 1000;

const listPage = async (world: World, query: string): Promise<z.infer<typeof SessionPageSchema>> => {
  const response = await world.fetch(world.owner, "GET", `/v1/sessions?${query}`);
  assert.equal(response.status, 200, `${query}: ${await response.clone().text()}`);
  return SessionPageSchema.parse(await response.json());
};

const mcpPage = async (world: World, args: Record<string, unknown>): Promise<z.infer<typeof SessionPageSchema>> => {
  const result = await tool(world, world.owner, "tumpel_session_list", args);
  assert.ok(result.ok, result.text);
  return SessionPageSchema.parse(JSON.parse(result.text));
};

test("sessions.list state filter matches the effective state it returns when a host stops reporting", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();

  const live = await world.online(world.owner, "live-host", { boxCapacity: 2 });
  await world.startSession({ prompt: "live running", tags: [] });
  const liveRunning = live.takeOffer();
  await live.claims(liveRunning);
  await world.tick(1);

  await world.startSession({ prompt: "live idle", tags: [] });
  const liveIdle = live.takeOffer();
  await live.claims(liveIdle);
  await live.finishes(liveIdle);
  await world.tick(1);

  const stale = await world.online(world.owner, "stale-host", { boxCapacity: 4 });
  stale.quiet();

  await world.startSession({ prompt: "stale stopped", tags: [] });
  const staleStopped = stale.takeOffer();
  await stale.claims(staleStopped);
  await stale.finishes(staleStopped);
  const stopResponse = await world.fetch(world.owner, "POST", `/v1/sessions/${staleStopped.sessionId}/stop`, "{}");
  assert.equal(stopResponse.status, 200, await stopResponse.clone().text());
  stale.take("BoxTeardown");
  await stale.says({ type: "BoxGone", sessionId: staleStopped.sessionId, boxId: staleStopped.boxId });
  await world.tick(1);

  await world.startSession({ prompt: "stale idle", tags: [] });
  const staleIdle = stale.takeOffer();
  await stale.claims(staleIdle);
  await stale.finishes(staleIdle);
  await world.tick(1);

  await world.startSession({ prompt: "stale running", tags: [] });
  const staleRunning = stale.takeOffer();
  await stale.claims(staleRunning);
  await stale.beats({
    heldTurnIds: [staleRunning.turnId],
    heldSessionIds: [staleRunning.sessionId, staleIdle.sessionId],
  });

  await world.passes(GRACE_MS + 1_000);

  const runningPage = await listPage(world, "limit=50&state=Running");
  assert.deepEqual(
    runningPage.items.map(({ sessionId, state }) => ({ sessionId, state })),
    [{ sessionId: liveRunning.sessionId, state: "Running" }],
  );
  assert.deepEqual(await mcpPage(world, { limit: 50, state: "Running" }), runningPage);

  const runningLimited = await listPage(world, "limit=1&state=Running");
  assert.deepEqual(
    runningLimited.items.map(({ sessionId, state }) => ({ sessionId, state })),
    [{ sessionId: liveRunning.sessionId, state: "Running" }],
  );
  assert.equal(runningLimited.nextCursor, null);

  const idlePage = await listPage(world, "limit=50&state=Idle");
  assert.deepEqual(
    idlePage.items.map(({ sessionId, state }) => ({ sessionId, state })),
    [{ sessionId: liveIdle.sessionId, state: "Idle" }],
  );

  const unknownPage = await listPage(world, "limit=50&state=Unknown");
  assert.deepEqual(
    unknownPage.items.map(({ sessionId, state }) => ({ sessionId, state })),
    [
      { sessionId: staleRunning.sessionId, state: "Unknown" },
      { sessionId: staleIdle.sessionId, state: "Unknown" },
    ],
  );
  assert.deepEqual(await mcpPage(world, { limit: 50, state: "Unknown" }), unknownPage);

  const unknownFirst = await listPage(world, "limit=1&state=Unknown");
  assert.deepEqual(
    unknownFirst.items.map(({ sessionId }) => sessionId),
    [staleRunning.sessionId],
  );
  assert.equal(unknownFirst.total, 2);
  assert.ok(unknownFirst.nextCursor);
  const unknownSecond = await listPage(
    world,
    `limit=1&state=Unknown&after=${encodeURIComponent(unknownFirst.nextCursor)}`,
  );
  assert.deepEqual(
    unknownSecond.items.map(({ sessionId }) => sessionId),
    [staleIdle.sessionId],
  );
  assert.equal(unknownSecond.total, 2);
  assert.equal(unknownSecond.nextCursor, null);

  const stoppedPage = await listPage(world, "limit=50&state=Stopped");
  assert.deepEqual(
    stoppedPage.items.map(({ sessionId, state }) => ({ sessionId, state })),
    [{ sessionId: staleStopped.sessionId, state: "Stopped" }],
  );

  await stale.beats({
    heldTurnIds: [staleRunning.turnId],
    heldSessionIds: [staleRunning.sessionId, staleIdle.sessionId],
  });

  assert.deepEqual((await listPage(world, "limit=50&state=Unknown")).items, []);
  assert.deepEqual(
    (await listPage(world, "limit=50&state=Running")).items.map(({ sessionId, state }) => ({ sessionId, state })),
    [
      { sessionId: staleRunning.sessionId, state: "Running" },
      { sessionId: liveRunning.sessionId, state: "Running" },
    ],
  );
  assert.deepEqual(
    (await listPage(world, "limit=50&state=Idle")).items.map(({ sessionId, state }) => ({ sessionId, state })),
    [
      { sessionId: staleIdle.sessionId, state: "Idle" },
      { sessionId: liveIdle.sessionId, state: "Idle" },
    ],
  );
});
