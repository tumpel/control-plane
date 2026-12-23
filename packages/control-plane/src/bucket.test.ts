import assert from "node:assert/strict";
import { test } from "node:test";
import { type Buckets, FULL_BUCKETS, fullAt, take } from "./bucket.ts";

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

  const again = send(1, WRITES, burst.buckets, NOON + 2 * SECOND);
  assert.deepEqual(again.refused, []);

  let { buckets } = again;
  for (let now = NOON + MINUTE; now <= NOON + 5 * MINUTE; now += 2 * SECOND) {
    assert.ok(fullAt(WRITES, buckets).soft > now);
    const taken = take(WRITES, buckets, now);
    assert.equal(taken.retryAt, null);
    buckets = taken.buckets;
  }
  assert.equal(fullAt(WRITES, buckets).soft, NOON + 7 * MINUTE);

  const next = send(41, WRITES, buckets, NOON + 8 * MINUTE);
  assert.deepEqual(next.passedSoft, [41]);
  assert.deepEqual(next.refused, []);
});

test("a refused request takes nothing, and the next one fits at the moment the refusal names", () => {
  const { buckets } = send(70, WRITES, FULL_BUCKETS, NOON);
  const refusal = take(WRITES, buckets, NOON);
  assert.deepEqual(refusal, { buckets, passedSoft: true, retryAt: NOON + 1.5 * SECOND });
  assert.deepEqual(send(2, WRITES, buckets, NOON + 1.5 * SECOND).refused, [2]);
});

test("a request fits only once its bucket has earned it, at a rate that is no whole number of milliseconds", () => {
  const rate = { perMinute: 90, burst: 1 };
  const limit = { soft: rate, hard: rate };
  const { buckets } = take(limit, FULL_BUCKETS, NOON);
  assert.equal(take(limit, buckets, NOON + 666).retryAt, NOON + 667);
  assert.equal(take(limit, buckets, NOON + 667).retryAt, null);
});

test("with equal soft and hard values the first refused request is the one that passes the soft limit", () => {
  const equal = { soft: WRITES.hard, hard: WRITES.hard };
  const { passedSoft, refused } = send(72, equal, FULL_BUCKETS, NOON);
  assert.deepEqual(passedSoft, [71, 72]);
  assert.deepEqual(refused, [71, 72]);
});

test("a request with an earlier clock than the last one gives a client nothing extra", () => {
  const { buckets } = send(69, WRITES, FULL_BUCKETS, NOON);
  const late = take(WRITES, buckets, NOON - 5 * SECOND);
  assert.equal(late.retryAt, null);
  assert.equal(take(WRITES, late.buckets, NOON).retryAt, NOON + 1.5 * SECOND);
});

test("a changed limit keeps what a client in debt has left and fills it at the new rate", () => {
  const { buckets } = send(70, WRITES, FULL_BUCKETS, NOON);

  const raised = { soft: { perMinute: 60, burst: 80 }, hard: { perMinute: 120, burst: 140 } };
  assert.equal(take(raised, buckets, NOON).retryAt, NOON + 0.5 * SECOND);
  assert.deepEqual(send(3, raised, buckets, NOON + SECOND).refused, [3]);
  assert.deepEqual(fullAt(raised, buckets), { soft: NOON + 80 * SECOND, hard: NOON + 70 * SECOND });

  const lowered = { soft: { perMinute: 10, burst: 20 }, hard: { perMinute: 20, burst: 30 } };
  assert.equal(take(lowered, buckets, NOON).retryAt, NOON + 3 * SECOND);
  const { buckets: sixtyLeft } = send(10, WRITES, FULL_BUCKETS, NOON);
  assert.deepEqual(fullAt(lowered, sixtyLeft), { soft: NOON, hard: NOON });
  const { passedSoft, refused } = send(31, lowered, sixtyLeft, NOON);
  assert.equal(passedSoft[0], 21);
  assert.deepEqual(refused, [31]);
});

test("a raised burst gives a full soft bucket nothing extra while the hard one is in debt", () => {
  const limit = { soft: { perMinute: 40, burst: 40 }, hard: { perMinute: 40, burst: 70 } };
  const { buckets } = send(70, limit, FULL_BUCKETS, NOON);
  assert.deepEqual(fullAt(limit, buckets), { soft: NOON + 60 * SECOND, hard: NOON + 105 * SECOND });

  const raised = { soft: { perMinute: 40, burst: 100 }, hard: { perMinute: 40, burst: 200 } };
  const { passedSoft, refused } = send(41, raised, buckets, NOON + 60 * SECOND);
  assert.deepEqual(passedSoft, [41]);
  assert.deepEqual(refused, [41]);
});
