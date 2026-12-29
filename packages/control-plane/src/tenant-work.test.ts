import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { CollectedWork, WorkUnsent } from "./tenant-work.ts";
import type { WorkMessage } from "./work.ts";

type Queues = Parameters<CollectedWork["send"]>[0];
type MoveQueue = Parameters<CollectedWork["sendMoves"]>[0];

const collect = (sendBatch: (workIds: string[]) => Promise<void>) => {
  const entries = new Map<string, unknown>();
  const kv = {
    put: (key: string, value: unknown) => void entries.set(key, value),
    delete: (key: string) => entries.delete(key),
    list: ({ prefix = "" }) => [...entries].filter(([key]) => key.startsWith(prefix)),
  };
  const work = new CollectedWork(() => ({ kv }) as never);
  const queue = { sendBatch: (batch: { body: WorkMessage }[]) => sendBatch(batch.map(({ body }) => body.workId)) };
  return {
    add: (workId: string) => work.add(workId, { type: "WakeSubscription", subscriptionId: "subscription" }),
    send: () => work.send({ WORK: queue, CALLS: queue } as unknown as Queues, "tenant"),
    move: () => work.movePrompts("turn"),
    sendMoves: () => work.sendMoves({ SESSION_ARCHIVE: queue } as unknown as MoveQueue, "tenant"),
  };
};

test("a send that never settles is refused after 10 seconds, and the next call sends its message again", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const sent: string[][] = [];
  const { add, send } = collect((workIds) => {
    sent.push(workIds);
    return sent.length === 1 ? new Promise(() => undefined) : Promise.resolve();
  });
  add("first");
  const refused = [send(), send()].map((call) => assert.rejects(call, WorkUnsent));
  mock.timers.tick(10_000);
  await Promise.all(refused);
  assert.deepEqual(sent, [["first"]]);

  add("second");
  await send();
  assert.deepEqual(sent, [["first"], ["first", "second"]]);
});

test("a call ends although new work arrives during its send", async () => {
  const sent: string[][] = [];
  const { add, send } = collect(async (workIds) => {
    sent.push(workIds);
    if (sent.length < 5) add(`during-${sent.length}`);
  });
  add("first");
  await send();
  assert.deepEqual(sent, [["first"]]);
});

test("the next move after the same turn is sent although it was added while the one before it was being sent", async () => {
  const sent: string[][] = [];
  const { move, sendMoves } = collect(async (workIds) => {
    sent.push(workIds);
    if (sent.length === 1) move();
  });
  move();
  await sendMoves();
  await sendMoves();
  assert.deepEqual(
    sent.map((workIds) => workIds.length),
    [1, 1],
  );
  assert.equal(new Set(sent.flat()).size, 2);
});
