import assert from "node:assert/strict";
import { test } from "node:test";
import { HostSchema, ProblemSchema } from "@tumpel/schemas";
import { UNMETERED, World } from "./harness/world.ts";

test("a host patch changes name and percentage, keeps an explicit 0 and refuses null, unknown keys, gone, revoked and raced hosts", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const { hostId } = await world.enrol(world.owner, "before");
  const patch = (id: string, body: unknown) =>
    world.fetch(world.owner, "PATCH", `/v1/hosts/${id}`, JSON.stringify(body));
  const read = async () => {
    const host = HostSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/hosts/${hostId}`)).json());
    return [host.name, host.memoryOversubscriptionPercent];
  };
  const problem = async (response: Response) => [response.status, ProblemSchema.parse(await response.json()).code];

  const patched = await patch(hostId, { name: "after", memoryOversubscriptionPercent: 60 });
  assert.equal(patched.status, 200);
  const both = HostSchema.parse(await patched.json());
  assert.deepEqual([both.name, both.memoryOversubscriptionPercent], ["after", 60]);
  assert.deepEqual(await read(), ["after", 60]);

  assert.equal((await patch(hostId, { memoryOversubscriptionPercent: 0 })).status, 200);
  assert.deepEqual(await read(), ["after", 0]);

  assert.equal((await patch(hostId, { name: null })).status, 400);
  assert.equal((await patch(hostId, { name: "x", labels: [] })).status, 400);
  assert.equal((await patch(hostId, {})).status, 400);
  assert.deepEqual(await read(), ["after", 0]);

  assert.deepEqual(await problem(await patch(crypto.randomUUID(), { name: "ghost" })), [404, "NotFound"]);

  const prepare = world.db.prepare.bind(world.db);
  t.mock.method(world.db, "prepare", (query: string) => {
    if (query.includes("AND updated_at = ? AND state != 'Revoked'")) {
      world.db.sql.exec("UPDATE hosts SET name = 'racer', updated_at = updated_at + 1 WHERE host_id = ?", hostId);
    }
    return prepare(query);
  });
  assert.deepEqual(await problem(await patch(hostId, { name: "loser" })), [409, "Conflict"]);
  t.mock.restoreAll();
  assert.deepEqual(await read(), ["racer", 0]);

  assert.equal((await world.fetch(world.owner, "POST", `/v1/hosts/${hostId}/revoke`, "{}")).status, 200);
  assert.deepEqual(await problem(await patch(hostId, { name: "revoked" })), [410, "HostRevoked"]);
});
