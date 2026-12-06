import assert from "node:assert/strict";
import { test } from "node:test";
import { CloseCode, HostSchema, ProblemSchema, ReportedHostUsageSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";

const listed = async (world: World, path: string, hostId: string): Promise<string[]> => {
  const response = await world.fetch(world.owner, "GET", path);
  assert.equal(response.status, 200, await response.clone().text());
  const schema = path === "/v1/hosts" ? HostSchema : ReportedHostUsageSchema;
  return schema
    .array()
    .parse(await response.json())
    .map((row) => row.hostId)
    .filter((id) => id === hostId);
};

const centralRows = (world: World, hostId: string): number =>
  ["hosts", "host_channel_protocols", "host_guest_protocols"]
    .map((table) => world.db.sql.exec(`SELECT host_id FROM ${table} WHERE host_id = ?`, hostId).toArray().length)
    .reduce((sum, rows) => sum + rows, 0);

test("removing an online host revokes it, closing its channel, then deletes it, its labels and its usage", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const { hostId, key } = await world.enrol(world.owner, "host-1");
  const host = await world.connect(hostId, key, { protocolVersion: 44 });
  host.quiet();
  const labelled = await world.fetch(world.owner, "PUT", `/v1/hosts/${hostId}/labels`, '{"labels":["gpu"]}');
  assert.equal(labelled.status, 200, await labelled.clone().text());
  await world.until(
    `host ${hostId} reporting usage`,
    () => listed(world, "/v1/hosts/usage", hostId),
    (ids) => ids.length === 1,
  );
  assert.equal(centralRows(world, hostId), 2);

  const removed = await world.fetch(world.owner, "DELETE", `/v1/hosts/${hostId}`);
  assert.equal(removed.status, 204, await removed.clone().text());
  assert.equal((await host.closed()).code, CloseCode.Revoked);
  assert.equal(centralRows(world, hostId), 0);
  assert.deepEqual(await listed(world, "/v1/hosts", hostId), []);
  assert.deepEqual(await listed(world, "/v1/hosts/usage", hostId), []);
  assert.deepEqual(world.tenantSql().exec("SELECT host_id FROM host_disk_free").toArray(), []);
  const read = await world.fetch(world.owner, "GET", `/v1/hosts/${hostId}`);
  assert.equal(read.status, 404);
  const again = await world.fetch(world.owner, "DELETE", `/v1/hosts/${hostId}`);
  assert.equal(again.status, 404);
  assert.equal(ProblemSchema.parse(await again.json()).code, "NotFound");

  const reconnected = await world.connect(hostId, key, { protocolVersion: 44 });
  assert.equal((await reconnected.closed()).code, CloseCode.Revoked);
});

test("removing a host an interrupted revoke left Revoked closes its still open channel and forgets its usage first", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: 44 });
  host.quiet();
  const marked = await world.db
    .prepare("UPDATE hosts SET state = 'Revoked', updated_at = updated_at + 1 WHERE host_id = ?")
    .bind(host.hostId)
    .run();
  assert.equal(marked.meta.changes, 1);
  assert.deepEqual(await listed(world, "/v1/hosts/usage", host.hostId), [host.hostId]);

  const removed = await world.fetch(world.owner, "DELETE", `/v1/hosts/${host.hostId}`);
  assert.equal(removed.status, 204, await removed.clone().text());
  assert.equal((await host.closed()).code, CloseCode.Revoked);
  assert.equal(centralRows(world, host.hostId), 0);
  assert.deepEqual(await listed(world, "/v1/hosts", host.hostId), []);
  assert.deepEqual(world.tenantSql().exec("SELECT host_id FROM host_reports").toArray(), []);
});
