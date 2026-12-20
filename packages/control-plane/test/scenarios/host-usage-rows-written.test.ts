import assert from "node:assert/strict";
import { test } from "node:test";
import { World } from "./harness/world.ts";

test("changed and repeated host usage reports keep their write counts", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "metered", { protocolVersion: 52 });
  host.quiet();
  await world.settle();

  const beforeChange = world.tenantRowsWritten();
  await host.reports({ loadAverage: 0.5 });
  await world.settle();
  const changed = world.tenantRowsWritten() - beforeChange;

  const beforeRepeat = world.tenantRowsWritten();
  await host.reports({ loadAverage: 0.5 });
  await world.settle();
  const repeated = world.tenantRowsWritten() - beforeRepeat;

  assert.deepEqual({ changed, repeated }, { changed: 5, repeated: 0 });
});
