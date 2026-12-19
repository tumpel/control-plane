import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionSchema } from "@tumpel/schemas";
import { SessionPageSchema } from "@tumpel/session-list-schemas";
import { World } from "./harness/world.ts";
import { tool } from "./trigger-fixtures.ts";

test("session list rejects a malformed host id and filters live sessions by host", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const malformed = await tool(world, world.owner, "tumpel_session_list", {
    hostId: "07db0f71-049a-4985-af8b-117cb62f3b510",
    limit: 50,
  });
  assert.equal(malformed.ok, false);
  assert.match(malformed.text, /hostId: must be a UUID; copy the ID from the host list or a host read/);

  const first = await world.online(world.owner, "host-1", { boxCapacity: 1 });
  const second = await world.online(world.owner, "host-2", { boxCapacity: 1 });
  await Promise.all([
    world.startSession({ prompt: "first host session", tags: [] }),
    world.startSession({ prompt: "second host session", tags: [] }),
  ]);
  const firstOffer = first.takeOffer();
  const secondOffer = second.takeOffer();
  await first.claims(firstOffer);
  await first.finishes(firstOffer);
  await second.claims(secondOffer);

  for (const [host, offer] of [
    [first, firstOffer],
    [second, secondOffer],
  ] as const) {
    const sessionId = offer.sessionId;
    const get = await tool(world, world.owner, "tumpel_session_get", { sessionId });
    assert.ok(get.ok, get.text);
    const read = SessionSchema.parse(JSON.parse(get.text));
    assert.ok("hostId" in read);
    assert.equal(read.hostId, host.hostId);
    assert.equal(read.state, host === first ? "Idle" : "Running");
    const list = await tool(world, world.owner, "tumpel_session_list", { hostId: host.hostId, limit: 50 });
    assert.ok(list.ok, list.text);
    const listed = SessionPageSchema.parse(JSON.parse(list.text)).items;
    assert.deepEqual(
      listed.map(({ sessionId: listedId }) => listedId),
      [sessionId],
    );
  }
});
