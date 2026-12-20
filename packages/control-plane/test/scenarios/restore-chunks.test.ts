import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "./harness/snapshots.ts";
import { World } from "./harness/world.ts";

test("a restore chunk ask after its turn ended still receives downloads", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({ prompt: "store a snapshot", tags: [] });
  const first = host.takeOffer();
  await host.claims(first);
  await host.finishes(first);
  await host.dropsIdleBox(first);

  const { turnId } = await world.sendTurn(sessionId, "restore the snapshot");
  const restoring = host.takeOffer();
  assert.equal(restoring.turnId, turnId);
  await host.claims(restoring);
  const manifest = JSON.stringify({ entries: [] });
  const digest = sha256(manifest);
  const chunks = [{ digest, packDigest: digest, offset: 0, length: manifest.length }];
  host.send({ type: "RestoreChunks", turnId, part: 1, chunks });
  assert.equal((await host.next("RestoreDownloads")).packs[0]?.packDigest, digest);

  const stopped = await world.fetch(world.owner, "POST", `/v1/sessions/${sessionId}/stop?cancelTurn=true`);
  assert.equal(stopped.status, 200, await stopped.text());
  assert.equal((await world.turn(turnId)).state, "Failed");

  host.send({ type: "RestoreChunks", turnId, part: 2, chunks });
  const answer = await host.next("RestoreDownloads");
  assert.equal(answer.turnId, turnId);
  assert.equal(answer.part, 2);
  assert.equal(answer.packs[0]?.packDigest, digest);
});
