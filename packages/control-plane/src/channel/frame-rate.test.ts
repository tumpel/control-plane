import assert from "node:assert/strict";
import { test } from "node:test";
import { admitFrame, frameRateAt } from "./frame-rate.ts";

const NOON = Date.UTC(2026, 11, 23, 12);
const FAST = { perMinute: 600, burst: 1 };

test("every frame is refused until the moment its bucket holds one again, which is the moment a refusal names", () => {
  const { frames } = admitFrame(frameRateAt({ soft: FAST, hard: FAST }, null, NOON), "host", "BoxGone", NOON);
  const refused = admitFrame(frames, "host", "BoxGone", NOON);
  assert.equal(refused.retryAt, NOON + 100);
  assert.equal(admitFrame(refused.frames, "host", "BoxGone", NOON + 99).retryAt, NOON + 100);
  assert.equal(admitFrame(refused.frames, "host", "BoxGone", NOON + 100).retryAt, null);
});

test("a connection opened by the release before gets a full burst, and that release still reads its count", () => {
  const limit = { soft: FAST, hard: FAST };
  const frames = frameRateAt(limit, { framesPerMinute: 600, windowStart: NOON, count: 599 }, NOON);
  assert.equal(admitFrame(frames, "host", "BoxGone", NOON).retryAt, null);
  assert.deepEqual([frames.framesPerMinute, frames.windowStart, frames.count], [600, 0, 0]);
});
