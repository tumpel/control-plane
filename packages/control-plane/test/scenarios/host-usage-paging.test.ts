import assert from "node:assert/strict";
import { test } from "node:test";
import { HostUsagePageSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";

test("paging host usage by update time reaches every online host once, whatever time passes between pages", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const online = new Set<string>();
  for (const name of ["host-1", "host-2", "host-3"]) {
    const host = await world.online(world.owner, name, { oversubscribed: true });
    host.quiet();
    online.add(host.hostId);
    await world.tick(1_000);
  }

  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const query: string = cursor === null ? "" : `&after=${encodeURIComponent(cursor)}`;
    const response = await world.fetch(world.owner, "GET", `/v1/hosts/usage?order=UpdatedDescending&limit=1${query}`);
    assert.equal(response.status, 200, await response.clone().text());
    const page = HostUsagePageSchema.parse(await response.json());
    seen.push(...page.items.map((row) => row.hostId));
    cursor = page.nextCursor;
    await world.tick(1_000);
  } while (cursor !== null);

  assert.deepEqual(seen.toSorted(), [...online].toSorted());
});
