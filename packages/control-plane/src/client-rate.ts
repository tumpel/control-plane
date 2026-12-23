import type {
  DeviceClientSchema,
  LimitClientSchema,
  SessionClientSchema,
  SignInClientSchema,
  SoftLimitPassSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { type Buckets, FULL_BUCKETS, fullAt, take } from "./bucket.ts";
import type { RateLimit, RateLimitKind } from "./limits.ts";

export type LimitClient = z.infer<typeof LimitClientSchema>;
export type SignedInClient =
  | z.infer<typeof SessionClientSchema>
  | z.infer<typeof DeviceClientSchema>
  | z.infer<typeof SignInClientSchema>;
export type SoftLimitPass = z.infer<typeof SoftLimitPassSchema>;

export type RateUse = {
  buckets: Buckets;
  since: number;
  used: number;
  calls: Record<string, number>;
  signalled: boolean;
};

const LISTED_CALLS = 10;

export const idOf = (client: LimitClient): string => {
  switch (client.kind) {
    case "Session":
      return client.sessionId;
    case "Device":
      return client.deviceId;
    case "SignIn":
      return client.grantId;
    case "Webhook":
      return client.source;
    case "Host":
      return client.hostId;
  }
};

const COUNTED: Record<RateLimitKind, string> = {
  Writes: "writes",
  Reads: "reads",
  WebhookDeliveries: "deliveries",
  HostFrames: "frames",
};

const CLIENT_NAMES: Record<LimitClient["kind"], string> = {
  Session: "Session",
  Device: "Device",
  SignIn: "Sign-in",
  Webhook: "Webhook source",
  Host: "Host",
};

export const passedHard = (
  client: LimitClient,
  limit: RateLimitKind,
  { burst, perMinute }: RateLimit["hard"],
): string =>
  `${CLIENT_NAMES[client.kind]} ${idOf(client)} passed its hard limit of ${burst} ${COUNTED[limit]} at once and ${perMinute} a minute`;

const restedAt = (now: number, buckets: Buckets): RateUse => ({
  buckets,
  since: now,
  used: 0,
  calls: {},
  signalled: false,
});

export const unused = (now: number): RateUse => restedAt(now, FULL_BUCKETS);

export const settled = (limit: RateLimit, use: RateUse, now: number): RateUse | null => {
  const full = fullAt(limit, use.buckets);
  if (full.soft > now) return use;
  return full.hard > now ? restedAt(now, use.buckets) : null;
};

export const useRate = (
  limit: RateLimit,
  held: RateUse,
  call: string,
  now: number,
): { use: RateUse; signals: boolean; retryAt: number | null } => {
  const use = settled(limit, held, now) ?? unused(now);
  const { buckets, passedSoft, retryAt } = take(limit, use.buckets, now);
  const signals = passedSoft && !use.signalled;
  if (retryAt !== null) return { use, signals, retryAt };
  const calls = { ...use.calls, [call]: (use.calls[call] ?? 0) + 1 };
  return { use: { ...use, buckets, used: use.used + 1, calls }, signals, retryAt };
};

export const passOf = (
  kind: RateLimitKind,
  { soft }: RateLimit,
  client: LimitClient,
  { used, since, calls }: RateUse,
): SoftLimitPass => ({
  limit: kind,
  scope: "Client",
  softPerMinute: soft.perMinute,
  softBurst: soft.burst,
  used,
  since,
  most: {
    client,
    used,
    calls: Object.entries(calls)
      .map(([call, count]) => ({ call, used: count }))
      .sort((a, b) => b.used - a.used)
      .slice(0, LISTED_CALLS),
  },
});
