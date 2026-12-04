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

  type Statement = ReturnType<typeof world.db.prepare>;
  const reached = (value: string) => {
    let resolve = (): void => undefined;
    const done = new Promise<void>((settle) => {
      resolve = settle;
    });
    return { value, done, resolve };
  };
  const loserAtWrite = reached("loser");
  const winnerWritten = reached("winner");
  const holdWrite = (statement: Statement, params: unknown[]): void => {
    const run = statement.run.bind(statement);
    if (params.includes(winnerWritten.value)) {
      statement.run = async () => {
        await loserAtWrite.done;
        const ran = await run();
        winnerWritten.resolve();
        return ran;
      };
    }
    if (params.includes(loserAtWrite.value)) {
      statement.run = async () => {
        loserAtWrite.resolve();
        await winnerWritten.done;
        return run();
      };
    }
  };
  const prepare = world.db.prepare.bind(world.db);
  t.mock.method(world.db, "prepare", (query: string) => {
    const statement = prepare(query);
    const bind = statement.bind.bind(statement);
    statement.bind = (...params: unknown[]) => {
      holdWrite(statement, params);
      return bind(...params);
    };
    return statement;
  });
  const [won, lost] = await Promise.all([
    patch(hostId, { name: "winner", memoryOversubscriptionPercent: 40 }),
    patch(hostId, { name: "loser", memoryOversubscriptionPercent: 70 }),
  ]);
  t.mock.restoreAll();
  assert.equal(won.status, 200);
  assert.deepEqual(await problem(lost), [409, "Conflict"]);
  assert.deepEqual(await read(), ["winner", 40]);

  assert.equal((await world.fetch(world.owner, "POST", `/v1/hosts/${hostId}/revoke`, "{}")).status, 200);
  assert.deepEqual(await problem(await patch(hostId, { name: "revoked" })), [410, "HostRevoked"]);
});
