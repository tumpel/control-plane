import { passOf, type RateUse, type SoftLimitPass, settled, unused, useRate } from "../client-rate.ts";
import type { RateLimit } from "../limits.ts";

export type FramesOfPreviousRelease = { framesPerMinute: number; windowStart: number; count: number };

export type FrameRate = FramesOfPreviousRelease & {
  limit: RateLimit;
  readAt: number;
  use: RateUse;
  refusedUntil: number;
};

export type AdmittedFrame = { frames: FrameRate; pass: SoftLimitPass | null; retryAt: number | null };

const SHORTEST_REFUSAL_MS = 1_000;

export const hasFrameRate = (frames: FramesOfPreviousRelease | FrameRate): frames is FrameRate => "limit" in frames;

export const frameRateAt = (
  limit: RateLimit,
  held: FramesOfPreviousRelease | FrameRate | null,
  now: number,
): FrameRate => {
  const rate = held !== null && hasFrameRate(held) ? held : null;
  return {
    framesPerMinute: limit.hard.perMinute,
    windowStart: 0,
    count: 0,
    limit,
    readAt: now,
    use: (rate === null ? null : settled(rate.limit, rate.use, now)) ?? unused(now),
    refusedUntil: rate?.refusedUntil ?? 0,
  };
};

export const admitFrame = (frames: FrameRate, hostId: string, type: string, now: number): AdmittedFrame => {
  if (now < frames.refusedUntil) return { frames, pass: null, retryAt: frames.refusedUntil };
  const { use, signals, retryAt } = useRate(frames.limit, frames.use, type, now);
  const pass = signals ? passOf("HostFrames", frames.limit, { kind: "Host", hostId }, use) : null;
  if (retryAt === null) return { frames: { ...frames, use }, pass, retryAt };
  const refusedUntil = Math.max(retryAt, now + SHORTEST_REFUSAL_MS);
  return { frames: { ...frames, use, refusedUntil }, pass, retryAt: refusedUntil };
};

export const signalled = (frames: FrameRate): FrameRate => ({ ...frames, use: { ...frames.use, signalled: true } });
