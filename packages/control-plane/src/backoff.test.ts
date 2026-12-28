import assert from "node:assert/strict";
import { test } from "node:test";
import { backoff } from "./backoff.ts";

const QUEUE_LONGEST_DELAY_SECONDS = 86_400;

test("a wait lies between half and all of a doubling step, in whole numbers the queue accepts up to its last try", (t) => {
  const random = t.mock.method(Math, "random", () => 0);
  const shortest = [0, 1, 10].map((retries) => backoff(60, retries));
  random.mock.mockImplementation(() => 0.999_999);
  const longest = [0, 1, 10].map((retries) => backoff(60, retries));
  assert.deepEqual(
    [shortest, longest],
    [
      [30, 60, 30_720],
      [60, 120, 61_440],
    ],
  );
  assert.ok(Math.max(...longest) <= QUEUE_LONGEST_DELAY_SECONDS);
});
