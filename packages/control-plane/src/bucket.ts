type Rate = { perMinute: number; burst: number };
type RateLimit = { soft: Rate; hard: Rate };

export type Buckets = { softLeft: number; hardLeft: number; countedAt: number };
export type Taken = { buckets: Buckets; passedSoft: boolean; retryAt: number | null };

const REQUEST_COST = 60_000;

export const FULL_BUCKETS: Buckets = { softLeft: 0, hardLeft: 0, countedAt: 0 };

const refill = ({ perMinute, burst }: Rate, left: number, elapsed: number): number =>
  Math.min(burst * REQUEST_COST, left + elapsed * perMinute);

const fillTime = ({ perMinute }: Rate, missing: number): number => Math.ceil(Math.max(0, missing) / perMinute);

export const fullAt = ({ soft, hard }: RateLimit, buckets: Buckets): { soft: number; hard: number } => ({
  soft: buckets.countedAt + fillTime(soft, soft.burst * REQUEST_COST - buckets.softLeft),
  hard: buckets.countedAt + fillTime(hard, hard.burst * REQUEST_COST - buckets.hardLeft),
});

export const take = ({ soft, hard }: RateLimit, buckets: Buckets, now: number): Taken => {
  const countedAt = Math.max(buckets.countedAt, now);
  const elapsed = countedAt - buckets.countedAt;
  const softLeft = refill(soft, buckets.softLeft, elapsed);
  const hardLeft = refill(hard, buckets.hardLeft, elapsed);
  const passedSoft = softLeft < REQUEST_COST;
  if (hardLeft < REQUEST_COST) {
    return { buckets, passedSoft, retryAt: countedAt + fillTime(hard, REQUEST_COST - hardLeft) };
  }
  return {
    buckets: {
      softLeft: Math.max(0, softLeft - REQUEST_COST),
      hardLeft: hardLeft - REQUEST_COST,
      countedAt,
    },
    passedSoft,
    retryAt: null,
  };
};
