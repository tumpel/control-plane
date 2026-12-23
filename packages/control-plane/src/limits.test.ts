import assert from "node:assert/strict";
import { test } from "node:test";
import { limitsOf } from "./limits.ts";

test("a soft write limit at or above the hard one is refused", () => {
  const withSoft = (softWritesPerMinute: number) => ({
    TUMPEL_LIMITS: {
      defaultTier: "Configured",
      freeTenantsPerAccount: 1,
      configured: [],
      readsPerMinute: 10,
      writesPerMinute: 10,
      softWritesPerMinute,
      hostFramesPerMinute: 10,
      ceiling: { writesPerMinute: 10, hostFramesPerMinute: 10, usage: [] },
    },
  });
  assert.equal(limitsOf(withSoft(9)).softWritesPerMinute, 9);
  assert.throws(() => limitsOf(withSoft(10)), /softWritesPerMinute 10, which is not below writesPerMinute 10/);
});
