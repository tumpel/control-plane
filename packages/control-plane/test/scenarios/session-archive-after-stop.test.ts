import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { type Host, TENANT_ID, World } from "./harness/world.ts";

const MINUTE_MS = 60_000;
const BoxTeardownSchema = z.object({ boxId: z.string() });

const stoppedSession = async (world: World, host: Host, prompt: string): Promise<string> => {
  const { sessionId } = await world.startSession({ prompt, tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.finishes(offer);
  await stops(world, host, sessionId);
  return sessionId;
};

const stops = async (world: World, host: Host, sessionId: string): Promise<void> => {
  await world.call("stopSession", { tenantId: TENANT_ID, sessionId, cancelledBy: null, now: Date.now() });
  const teardown = BoxTeardownSchema.parse(host.take("BoxTeardown"));
  await host.says({ type: "BoxGone", sessionId, boxId: teardown.boxId });
  assert.equal((await world.session(sessionId)).state, "Stopped");
};

const storedPrefixes = (world: World, sessionId: string): string[] => [
  `${TENANT_ID}/transcripts/${sessionId}/`,
  ...world
    .tenantSql()
    .exec<{ storage_key: string }>("SELECT storage_key FROM snapshots WHERE session_id = ?", sessionId)
    .toArray()
    .map((row) => row.storage_key),
];

const storedKeys = async (world: World, prefixes: string[]): Promise<string[]> => {
  const keys: string[] = [];
  for (const prefix of prefixes) keys.push(...(await world.store.list({ prefix })).objects.map((object) => object.key));
  return keys;
};

test("a stopped session is archived one hour after it stops and nothing it stored stays in the bucket", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const sessionId = await stoppedSession(world, host, "store a transcript and a snapshot");
  const prefixes = storedPrefixes(world, sessionId);
  assert.equal(prefixes.length, 2, "the turn stored a transcript and a snapshot");
  const stored = await storedKeys(world, prefixes);
  assert.deepEqual(
    world.archiveSends.map((send) => send.delaySeconds),
    [3600],
  );

  await world.tick(59 * MINUTE_MS);
  assert.equal((await world.session(sessionId)).state, "Stopped");
  assert.deepEqual(await storedKeys(world, prefixes), stored);

  await world.tick(2 * MINUTE_MS);
  assert.equal((await world.session(sessionId)).state, "Archived");
  assert.deepEqual(await storedKeys(world, prefixes), []);
  assert.deepEqual(
    world.archiveDeliveries.map((delivery) => delivery.outcome),
    ["Acked"],
  );
});

test("a session resumed, stopped again or deleted within the hour is left alone by the first stop's message", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const resumed = await stoppedSession(world, host, "resume me");
  const restopped = await stoppedSession(world, host, "stop me twice");
  const deleted = await stoppedSession(world, host, "delete me");
  const resumedPrefixes = storedPrefixes(world, resumed);
  const restoppedPrefixes = storedPrefixes(world, restopped);
  await world.tick(30 * MINUTE_MS);

  await world.sendTurn(resumed, "keep working");
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.finishes(offer);
  await world.sendTurn(restopped, "work once more");
  const again = host.takeOffer();
  await host.claims(again);
  await host.finishes(again);
  await stops(world, host, restopped);
  const restoppedLater = [...restoppedPrefixes, ...storedPrefixes(world, restopped)];
  await world.call("deleteSession", { tenantId: TENANT_ID, sessionId: deleted });
  await world.tick(31 * MINUTE_MS);

  assert.equal((await world.session(resumed)).state, "Idle");
  assert.notDeepEqual(await storedKeys(world, resumedPrefixes), []);
  assert.equal((await world.session(restopped)).state, "Stopped");
  assert.notDeepEqual(await storedKeys(world, restoppedLater), []);
  assert.deepEqual(
    world.archiveDeliveries.map((delivery) => delivery.outcome),
    ["Acked", "Acked", "Acked"],
  );

  await world.tick(30 * MINUTE_MS);
  assert.equal((await world.session(restopped)).state, "Archived");
  assert.deepEqual(await storedKeys(world, restoppedLater), []);
});
