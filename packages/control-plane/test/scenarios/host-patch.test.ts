import assert from "node:assert/strict";
import { test } from "node:test";
import { HostSchema, ProblemSchema } from "@tumpel/schemas";
import { newId } from "../../src/id.ts";
import { UNMETERED, World } from "./harness/world.ts";

test("a host patch changes name, both percentages and placement, keeps an explicit 0 and refuses null, out of range, unknown keys, gone, revoked and raced hosts", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const { hostId } = await world.enrol(world.owner, "before");
  const patch = (id: string, body: unknown) =>
    world.fetch(world.owner, "PATCH", `/v1/hosts/${id}`, JSON.stringify(body));
  const read = async () => {
    const host = HostSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/hosts/${hostId}`)).json());
    return [host.name, host.memoryOversubscriptionPercent, host.diskOversubscriptionPercent];
  };
  const problem = async (response: Response) => [response.status, ProblemSchema.parse(await response.json()).code];

  assert.deepEqual(await read(), ["before", 25, 100]);
  const patched = await patch(hostId, {
    name: "after",
    memoryOversubscriptionPercent: 60,
    diskOversubscriptionPercent: 300,
  });
  assert.equal(patched.status, 200);
  const all = HostSchema.parse(await patched.json());
  assert.deepEqual([all.name, all.memoryOversubscriptionPercent, all.diskOversubscriptionPercent], ["after", 60, 300]);
  assert.deepEqual(await read(), ["after", 60, 300]);

  assert.equal((await patch(hostId, { memoryOversubscriptionPercent: 0 })).status, 200);
  assert.deepEqual(await read(), ["after", 0, 300]);
  assert.equal((await patch(hostId, { diskOversubscriptionPercent: 0 })).status, 200);
  assert.deepEqual(await read(), ["after", 0, 0]);

  const placement = async () =>
    HostSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/hosts/${hostId}`)).json()).placement;
  assert.equal(await placement(), "Open");
  const paused = await patch(hostId, { placement: "Paused" });
  assert.equal(paused.status, 200);
  assert.equal(HostSchema.parse(await paused.json()).placement, "Paused");
  assert.equal(await placement(), "Paused");
  assert.equal((await patch(hostId, { placement: "Draining" })).status, 400);
  assert.equal((await patch(hostId, { placement: "Open" })).status, 200);
  assert.equal(await placement(), "Open");
  assert.deepEqual(await read(), ["after", 0, 0]);

  assert.equal((await patch(hostId, { name: null })).status, 400);
  assert.equal((await patch(hostId, { diskOversubscriptionPercent: 301 })).status, 400);
  assert.equal((await patch(hostId, { name: "x", labels: [] })).status, 400);
  assert.equal((await patch(hostId, {})).status, 400);
  assert.deepEqual(await read(), ["after", 0, 0]);

  assert.deepEqual(await problem(await patch(newId(), { name: "ghost" })), [404, "NotFound"]);

  let reads = 0;
  let release = (): void => undefined;
  const bothRead = new Promise<void>((settle) => {
    release = settle;
  });
  const prepare = world.db.prepare.bind(world.db);
  t.mock.method(world.db, "prepare", (query: string) => {
    const statement = prepare(query);
    if (!query.includes('from "hosts" where ("hosts"."tenant_id" = ? and "hosts"."host_id" = ?)')) return statement;
    const raw = statement.raw.bind(statement);
    statement.raw = async () => {
      const rows = await raw();
      if (reads >= 2) return rows;
      reads += 1;
      if (reads === 2) release();
      await bothRead;
      return rows;
    };
    return statement;
  });
  const raced = await Promise.all(
    (
      [
        ["first", 40],
        ["second", 70],
      ] as const
    ).map(async ([name, percent]) => {
      const response = await patch(hostId, { name, diskOversubscriptionPercent: percent });
      return { values: [name, 0, percent], status: response.status, body: await response.json() };
    }),
  );
  t.mock.restoreAll();
  assert.deepEqual(raced.map((race) => race.status).sort(), [200, 409]);
  assert.equal(ProblemSchema.parse(raced.find((race) => race.status === 409)?.body).code, "Conflict");
  assert.deepEqual(await read(), raced.find((race) => race.status === 200)?.values);

  assert.equal((await world.fetch(world.owner, "POST", `/v1/hosts/${hostId}/revoke`, "{}")).status, 200);
  assert.deepEqual(await problem(await patch(hostId, { name: "revoked" })), [410, "HostRevoked"]);
});

test("a patch, both label writes and a Hello that changes the supervisor version each advance updatedAt within one clock tick", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "ticks");
  const stamp = async () =>
    HostSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/hosts/${host.hostId}`)).json()).updatedAt;
  const stamps = [await stamp()];

  assert.equal((await world.fetch(world.owner, "PATCH", `/v1/hosts/${host.hostId}`, '{"name":"patched"}')).status, 200);
  stamps.push(await stamp());
  const labels = await world.fetch(world.owner, "PUT", `/v1/hosts/${host.hostId}/labels`, '{"labels":["a"]}');
  assert.equal(labels.status, 200);
  stamps.push(await stamp());
  const added = await world.fetch(world.owner, "PATCH", `/v1/hosts/${host.hostId}/labels`, '{"add":["b"]}');
  assert.equal(added.status, 200);
  stamps.push(await stamp());
  await world.reconnect(host, { supervisorVersion: "0.2.0" });
  await world.settle();
  const helloed = HostSchema.parse(await (await world.fetch(world.owner, "GET", `/v1/hosts/${host.hostId}`)).json());
  assert.equal(helloed.supervisorVersion, "0.2.0");
  stamps.push(helloed.updatedAt);

  const first = stamps[0] ?? 0;
  assert.deepEqual(stamps, [first, first + 1, first + 2, first + 3, first + 4]);
});
