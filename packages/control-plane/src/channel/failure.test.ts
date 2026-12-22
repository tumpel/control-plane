import assert from "node:assert/strict";
import { test } from "node:test";
import { resendable } from "./failure.ts";

test("a frame that runs out of call depth is sent again", () => {
  assert.equal(resendable(new Error("Subrequest depth limit exceeded.")), true);
  assert.equal(resendable(new Error("get: The request exceeded the maximum Workers subrequest depth. (10034)")), true);
});
