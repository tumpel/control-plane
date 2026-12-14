import assert from "node:assert/strict";
import { test } from "node:test";
import { retrying } from "./r2-stage.mjs";

test("retrying throws an invalid object name at once and retries an R2 internal error", async () => {
  let invalidCalls = 0;
  const waits = [];
  const invalid = retrying(
    {
      get: async () => {
        invalidCalls += 1;
        throw new Error("get: The specified object name is not valid. (10020)");
      },
    },
    async (ms) => waits.push(ms),
  );

  await assert.rejects(invalid.get("bad key"), /10020/);
  assert.equal(invalidCalls, 1);
  assert.deepEqual(waits, []);

  let transientCalls = 0;
  const transient = retrying(
    {
      get: async () => {
        transientCalls += 1;
        if (transientCalls === 1) {
          throw new Error("get: We encountered an internal error. Please try again. (10001)");
        }
        return "stored";
      },
    },
    async (ms) => waits.push(ms),
  );

  assert.equal(await transient.get("key"), "stored");
  assert.equal(transientCalls, 2);
  assert.deepEqual(waits, [250]);
});
