import assert from "node:assert/strict";
import { test } from "node:test";
import { type Buckets, FULL_BUCKETS, take } from "./bucket.ts";

const NOON = Date.UTC(2026, 11, 23, 12);
const SECOND = 1_000;
const MINUTE = 60_000;
const WRITES = { soft: { perMinute: 20, burst: 40 }, hard: { perMinute: 40, burst: 70 } };

const send = (count: number, limit: typeof WRITES, from: Buckets, now: number) => {
  let buckets = from;
  const passedSoft: number[] = [];
  const refused: number[] = [];
  for (let request = 1; request <= count; request += 1) {
    const taken = take(limit, buckets, now);
    buckets = taken.buckets;
    if (taken.passedSoft) passedSoft.push(request);
    if (taken.retryAt !== null) refused.push(request);
  }
  return { buckets, passedSoft, refused };
};

test("a session bursts, waits two seconds, keeps on and gets quiet, as the timed table says", () => {
  const burst = send(71, WRITES, FULL_BUCKETS, NOON);
  assert.equal(burst.passedSoft[0], 41);
  assert.deepEqual(burst.refused, [71]);
  assert.equal(take(WRITES, burst.buckets, NOON).retryAt, NOON + 1.5 * SECOND);

  const again = send(1, WRITES, burst.buckets, NOON + 2 * SECOND);
  assert.deepEqual(again.refused, []);

  let { buckets } = again;
  for (let now = NOON + MINUTE; now <= NOON + 5 * MINUTE; now += 2 * SECOND) {
    assert.ok(buckets.softFullAt > now);
    const taken = take(WRITES, buckets, now);
    assert.equal(taken.retryAt, null);
    buckets = taken.buckets;
  }
  assert.equal(buckets.softFullAt, NOON + 7 * MINUTE);

  const next = send(41, WRITES, buckets, NOON + 8 * MINUTE);
  assert.deepEqual(next.passedSoft, [41]);
  assert.deepEqual(next.refused, []);
});

test("a jump straight past the hard limit passes the soft one first, and a refused request takes nothing", () => {
  const { buckets } = send(70, WRITES, FULL_BUCKETS, NOON);
  const jump = send(500, WRITES, FULL_BUCKETS, NOON);
  assert.equal(jump.passedSoft[0], 41);
  assert.equal(jump.refused[0], 71);
  assert.equal(jump.refused.length, 430);
  assert.deepEqual(jump.buckets, buckets);

  const retryAt = NOON + 1.5 * SECOND;
  assert.equal(take(WRITES, jump.buckets, retryAt - 1).retryAt, retryAt);
  assert.deepEqual(send(2, WRITES, jump.buckets, retryAt).refused, [2]);
});

test("with equal soft and hard values the first refused request is the one that passes the soft limit", () => {
  const equal = { soft: WRITES.hard, hard: WRITES.hard };
  const { passedSoft, refused } = send(72, equal, FULL_BUCKETS, NOON);
  assert.deepEqual(passedSoft, [71, 72]);
  assert.deepEqual(refused, [71, 72]);
});

test("a rate that changes keeps the moment a client in debt has full buckets again", () => {
  const { buckets } = send(70, WRITES, FULL_BUCKETS, NOON);
  assert.deepEqual(buckets, { softFullAt: NOON + 120 * SECOND, hardFullAt: NOON + 105 * SECOND });

  const raised = { soft: { perMinute: 60, burst: 40 }, hard: { perMinute: 120, burst: 70 } };
  assert.equal(take(raised, buckets, NOON).retryAt, NOON + 70.5 * SECOND);
  const { passedSoft } = send(1, raised, buckets, NOON + 80 * SECOND);
  assert.deepEqual(passedSoft, [1]);
  assert.equal(take(raised, buckets, NOON + 80 * SECOND).buckets.softFullAt, NOON + 120 * SECOND);

  const lowered = { soft: { perMinute: 10, burst: 40 }, hard: { perMinute: 20, burst: 70 } };
  assert.equal(send(70, lowered, buckets, NOON).refused[0], 36);
});

test("a whole burst fits at a rate that is no whole number of milliseconds a request", () => {
  const rate = { perMinute: 90, burst: 600 };
  const { buckets, refused } = send(601, { soft: rate, hard: rate }, FULL_BUCKETS, NOON);
  assert.deepEqual(refused, [601]);
  assert.equal(take({ soft: rate, hard: rate }, buckets, NOON).retryAt, NOON + 666);
});
