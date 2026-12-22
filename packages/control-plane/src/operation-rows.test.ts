import assert from "node:assert/strict";
import { test } from "node:test";
import { countCursor, countingRows } from "./operation-rows.ts";

test("operations that interleave each report their own rows", async () => {
  const reported: unknown[] = [];
  const hostAnswer = Promise.withResolvers<void>();

  const heartbeat = countingRows(
    async () => {
      countCursor({ rowsRead: 4, rowsWritten: 1 });
      await hostAnswer.promise;
      countCursor({ rowsRead: 6, rowsWritten: 1 });
    },
    (rows) => reported.push(["heartbeat", rows]),
  );
  await countingRows(
    async () => countCursor({ rowsRead: 7, rowsWritten: 0 }),
    (rows) => reported.push(["list", rows]),
  );
  hostAnswer.resolve();
  await heartbeat;

  assert.deepEqual(reported, [
    ["list", { rowsRead: 7, rowsWritten: 0 }],
    ["heartbeat", { rowsRead: 10, rowsWritten: 2 }],
  ]);
});
