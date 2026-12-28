import { passOf, type RateUse, type SoftLimitPass, settled, unused, useRate } from "../client-rate.ts";
import type { RateLimit } from "../limits.ts";

export type FramesOfPreviousRelease = { framesPerMinute: number; windowStart: number; count: number };

export type FrameRate = FramesOfPreviousRelease & {
  limit: RateLimit;
  readAt: number;
  use: RateUse;
};

export type AdmittedFrame = { frames: FrameRate; pass: SoftLimitPass | null; retryAt: number | null };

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
  };
};

export const admitFrame = (frames: FrameRate, hostId: string, type: string, now: number): AdmittedFrame => {
  const { use, signals, retryAt } = useRate(frames.limit, frames.use, type, now);
  const pass = signals ? passOf("HostFrames", frames.limit, { kind: "Host", hostId }, use) : null;
  return { frames: { ...frames, use }, pass, retryAt };
};

export const signalled = (frames: FrameRate): FrameRate => ({ ...frames, use: { ...frames.use, signalled: true } });
