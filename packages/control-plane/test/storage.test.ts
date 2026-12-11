import assert from "node:assert/strict";
import { test } from "node:test";
import { storageFailed } from "../src/storage.ts";

test("storageFailed counts an R2 internal error and not an invalid object name", () => {
  assert.equal(storageFailed(new Error("get: We encountered an internal error. Please try again. (10001)")), true);
  assert.equal(storageFailed(new Error("put: The specified object name is not valid. (10020)")), false);
});
