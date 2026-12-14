import assert from "node:assert/strict";
import { test } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { retrying } from "./r2-stage.mjs";

test("retrying throws an invalid object name at once and retries an R2 internal error", async (t) => {
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({ modules: true, script: "export default {}", r2Buckets: ["STORE"] }),
  );
  t.after(() => miniflare.dispose());
  const bucket = await miniflare.getR2Bucket("STORE");
  const reader = { get: bucket.get.bind(bucket) };
  const get = t.mock.method(reader, "get");
  const waits = [];
  const store = retrying(reader, async (ms) => waits.push(ms));

  await assert.rejects(store.get("x".repeat(1025)), /10020/);
  assert.equal(get.mock.callCount(), 1);
  assert.deepEqual(waits, []);

  await bucket.put("key", "stored");
  get.mock.resetCalls();
  get.mock.mockImplementationOnce(async () => {
    throw new Error("get: We encountered an internal error. Please try again. (10001)");
  });

  const stored = await store.get("key");
  assert.equal(await stored.text(), "stored");
  assert.equal(get.mock.callCount(), 2);
  assert.deepEqual(waits, [250]);
});
