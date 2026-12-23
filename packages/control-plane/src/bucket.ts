type Rate = { perMinute: number; burst: number };
type RateLimit = { soft: Rate; hard: Rate };

export type Buckets = { softFullAt: number; hardFullAt: number };
export type Taken = { buckets: Buckets; passedSoft: boolean; retryAt: number | null };

const MINUTE_MS = 60_000;

export const FULL_BUCKETS: Buckets = { softFullAt: 0, hardFullAt: 0 };

const fitsAt = ({ perMinute, burst }: Rate, fullAt: number): number =>
  Math.floor(fullAt - ((burst - 1) * MINUTE_MS) / perMinute);

export const take = ({ soft, hard }: RateLimit, buckets: Buckets, now: number): Taken => {
  const softFullAt = Math.max(buckets.softFullAt, now);
  const hardFullAt = Math.max(buckets.hardFullAt, now);
  const passedSoft = fitsAt(soft, softFullAt) > now;
  const retryAt = fitsAt(hard, hardFullAt);
  if (retryAt > now) return { buckets, passedSoft, retryAt };
  return {
    buckets: {
      softFullAt: passedSoft
        ? Math.max(softFullAt, now + (soft.burst * MINUTE_MS) / soft.perMinute)
        : softFullAt + MINUTE_MS / soft.perMinute,
      hardFullAt: hardFullAt + MINUTE_MS / hard.perMinute,
    },
    passedSoft,
    retryAt: null,
  };
};
