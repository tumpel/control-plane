import type { D1Database } from "@cloudflare/workers-types/index.ts";
import {
  type DeploymentLimitsPatchSchema,
  DeploymentLimitsSchema,
  type LimitsPatchSchema,
  LimitsProfileSchema,
  OwnLimitsSchema,
  type RateLimitKindSchema,
  type RateLimitSchema,
  type TenantLimitsProfileSchema,
  type TenantLimitsSchema,
  TenantTierSchema,
  type TenantUsageWindowSchema,
  type UsageBudgetSchema,
  type WakeTriggerLimitSchema,
} from "@tumpel/schemas";
import { eq, sql } from "drizzle-orm";
import type { z } from "zod";
import { deploymentLimits, hosts, tenantLimitOverrides, tenants } from "./db/central-schema.ts";
import { centralDb } from "./db/client.ts";

const PresetSchema = LimitsProfileSchema.required();
const StoredDeploymentLimitsSchema = DeploymentLimitsSchema.extend({
  free: PresetSchema,
  configured: PresetSchema,
  ceiling: PresetSchema,
});

export type RateLimit = z.infer<typeof RateLimitSchema>;
export type RateLimitKind = z.infer<typeof RateLimitKindSchema>;
export type UsageBudget = z.infer<typeof UsageBudgetSchema>;
export type LimitsProfile = z.infer<typeof PresetSchema>;
export type OwnLimits = z.infer<typeof OwnLimitsSchema>;
export type LimitsPatch = z.infer<typeof LimitsPatchSchema>;
export type DeploymentLimits = z.infer<typeof StoredDeploymentLimitsSchema>;
export type DeploymentLimitsPatch = z.infer<typeof DeploymentLimitsPatchSchema>;
export type OldProfile = z.infer<typeof TenantLimitsProfileSchema>;
export type TenantLimitsView = z.infer<typeof TenantLimitsSchema>;
export type TenantTier = z.infer<typeof TenantTierSchema>;
export type UsageWindow = z.infer<typeof TenantUsageWindowSchema>;

export type StoredLimits = { deployment: DeploymentLimits; tier: TenantTier; own: OwnLimits | null };
export type LimitsInForce = {
  tier: TenantTier;
  source: TenantLimitsView["source"];
  limits: LimitsProfile;
  own: OwnLimits | null;
};

export const LIMIT_OF = {
  Writes: "writes",
  Reads: "reads",
  WebhookDeliveries: "webhookDeliveries",
  HostFrames: "hostFrames",
} as const satisfies Record<RateLimitKind, keyof LimitsProfile>;

const RATES = Object.values(LIMIT_OF);
const WAKE_TRIGGERS = ["wakeTriggersPerSession", "wakeTriggersPerTenant"] as const;

type Count = z.infer<typeof WakeTriggerLimitSchema>;

export const LIMITS_MAX_AGE_MS = 60_000;

const WINDOW_MS: Record<UsageWindow, number> = { Minute: 60_000, Hour: 3_600_000, Day: 86_400_000 };

export const windowStart = (window: UsageWindow, now: number): number => now - (now % WINDOW_MS[window]);

export const windowEnd = (window: UsageWindow, now: number): number => windowStart(window, now) + WINDOW_MS[window];

const sameBudget = (a: UsageBudget, b: UsageBudget): boolean => a.measure === b.measure && a.window === b.window;

const budgetName = ({ measure, window }: UsageBudget): string => `${measure} per ${window.toLowerCase()}`;

const lowerRate = ({ soft, hard }: RateLimit, maximum: RateLimit): RateLimit => {
  const perMinute = Math.min(hard.perMinute, maximum.hard.perMinute);
  const burst = Math.min(hard.burst, maximum.hard.burst);
  return {
    soft: {
      perMinute: Math.min(soft.perMinute, maximum.soft.perMinute, perMinute),
      burst: Math.min(soft.burst, maximum.soft.burst, burst),
    },
    hard: { perMinute, burst },
  };
};

const lowerCount = ({ soft, hard }: Count, maximum: Count): Count => {
  const most = Math.min(hard, maximum.hard);
  return { soft: Math.min(soft, maximum.soft, most), hard: most };
};

const lowerUsage = (usage: UsageBudget[], maximum: UsageBudget[]): UsageBudget[] => [
  ...usage.map((budget) => {
    const most = maximum.find((held) => sameBudget(held, budget)) ?? budget;
    return { ...budget, ...lowerCount(budget, most) };
  }),
  ...maximum.filter((held) => !usage.some((budget) => sameBudget(held, budget))),
];

export const limitsInForce = ({ deployment, tier, own }: StoredLimits): LimitsInForce => {
  const maximum = tier === "Free" ? deployment.free : deployment.ceiling;
  const chosen = { ...(tier === "Free" ? deployment.free : deployment.configured), ...own };
  const isOwn = own !== null && Object.keys(own).length > 0;
  return {
    tier,
    source: isOwn ? "Custom" : tier,
    limits: {
      writes: lowerRate(chosen.writes, maximum.writes),
      reads: lowerRate(chosen.reads, maximum.reads),
      webhookDeliveries: lowerRate(chosen.webhookDeliveries, maximum.webhookDeliveries),
      hostFrames: lowerRate(chosen.hostFrames, maximum.hostFrames),
      usage: lowerUsage(chosen.usage, maximum.usage),
      wakeTriggersPerSession: lowerCount(chosen.wakeTriggersPerSession, maximum.wakeTriggersPerSession),
      wakeTriggersPerTenant: lowerCount(chosen.wakeTriggersPerTenant, maximum.wakeTriggersPerTenant),
    },
    own: isOwn ? own : null,
  };
};

export const oldProfileOf = ({ writes, hostFrames, usage }: LimitsProfile): OldProfile => ({
  writesPerMinute: writes.hard.perMinute,
  hostFramesPerMinute: hostFrames.hard.perMinute,
  usage: usage.map(({ measure, window, hard }) => ({ measure, window, limit: hard })),
});

const hardAt = (perMinute: number, { soft }: RateLimit): RateLimit => ({
  soft: { perMinute: Math.min(soft.perMinute, perMinute), burst: Math.min(soft.burst, perMinute) },
  hard: { perMinute, burst: perMinute },
});

export const ownFromOldProfile = (profile: OldProfile, inForce: LimitsProfile): LimitsPatch => ({
  writes: hardAt(profile.writesPerMinute, inForce.writes),
  hostFrames: hardAt(profile.hostFramesPerMinute, inForce.hostFrames),
  usage: profile.usage.map(({ measure, window, limit }) => {
    const held = inForce.usage.find((budget) => budget.measure === measure && budget.window === window);
    return { measure, window, soft: Math.min(held?.soft ?? limit, limit), hard: limit };
  }),
});

const softPastHard = (name: string, { soft, hard }: RateLimit): string[] =>
  (["perMinute", "burst"] as const)
    .filter((part) => soft[part] > hard[part])
    .map((part) => `${name}.soft.${part} ${soft[part]} is over its hard value ${hard[part]}`);

export const selfFaults = (patch: LimitsPatch): string[] => [
  ...RATES.flatMap((name) => {
    const limit = patch[name];
    return limit === undefined ? [] : softPastHard(name, limit);
  }),
  ...WAKE_TRIGGERS.flatMap((name) => {
    const limit = patch[name];
    if (limit === undefined || limit.soft <= limit.hard) return [];
    return [`${name}.soft ${limit.soft} is over its hard value ${limit.hard}`];
  }),
  ...(patch.usage ?? []).flatMap((budget, index, usage) => [
    ...(budget.soft > budget.hard
      ? [`usage ${budgetName(budget)} has a soft value ${budget.soft} over its hard value ${budget.hard}`]
      : []),
    ...(usage.findIndex((held) => sameBudget(held, budget)) < index
      ? [`usage names ${budgetName(budget)} more than once`]
      : []),
  ]),
];

const holds = (budget: UsageBudget, maximum: UsageBudget): boolean =>
  budget.measure === maximum.measure &&
  WINDOW_MS[budget.window] >= WINDOW_MS[maximum.window] &&
  budget.soft <= maximum.soft &&
  budget.hard <= maximum.hard;

export const pastMaximum = (patch: LimitsPatch, maximum: LimitsProfile): string[] => [
  ...RATES.flatMap((name) => {
    const limit = patch[name];
    if (limit === undefined) return [];
    return (["soft", "hard"] as const).flatMap((level) =>
      (["perMinute", "burst"] as const)
        .filter((part) => limit[level][part] > maximum[name][level][part])
        .map((part) => `${name}.${level}.${part} ${limit[level][part]} is over ${maximum[name][level][part]}`),
    );
  }),
  ...WAKE_TRIGGERS.flatMap((name) => {
    const limit = patch[name];
    if (limit === undefined) return [];
    return (["soft", "hard"] as const)
      .filter((level) => limit[level] > maximum[name][level])
      .map((level) => `${name}.${level} ${limit[level]} is over ${maximum[name][level]}`);
  }),
  ...(patch.usage === undefined ? [] : maximum.usage)
    .filter((most) => !patch.usage?.some((budget) => holds(budget, most)))
    .map((most) => `usage needs ${budgetName(most)} at most ${most.soft} soft and ${most.hard} hard`),
];

export const deploymentFaults = (
  { free, configured, ceiling }: DeploymentLimitsPatch,
  storedCeiling: LimitsProfile,
): string[] => [
  ...Object.entries({ free, configured, ceiling }).flatMap(([preset, patch]) =>
    patch === undefined ? [] : selfFaults(patch).map((fault) => `${preset}: ${fault}`),
  ),
  ...(configured === undefined ? [] : pastMaximum(configured, { ...storedCeiling, ...ceiling })).map(
    (fault) => `configured is past the ceiling: ${fault}`,
  ),
];

const deploymentOf = (stored: string | null | undefined): DeploymentLimits => {
  if (typeof stored !== "string")
    throw new Error("the deployment_limits table has no row; run the database migrations");
  return StoredDeploymentLimitsSchema.parse(JSON.parse(stored));
};

export const readDeploymentLimits = async (db: D1Database): Promise<DeploymentLimits> => {
  const row = await centralDb(db).select({ limits: deploymentLimits.limits }).from(deploymentLimits).get();
  return deploymentOf(row?.limits);
};

export const mergeDeploymentLimits = async (
  db: D1Database,
  patch: DeploymentLimitsPatch,
  now: number,
): Promise<DeploymentLimits> => {
  const [row] = await centralDb(db)
    .update(deploymentLimits)
    .set({ limits: sql`json_patch(${deploymentLimits.limits}, ${JSON.stringify(patch)})`, updatedAt: now })
    .returning({ limits: deploymentLimits.limits });
  return deploymentOf(row?.limits);
};

const storedOf = (
  row: { limits: string | null; tier: string | null; overrides: string | null } | undefined,
): StoredLimits => {
  const deployment = deploymentOf(row?.limits);
  const overrides = row?.overrides ?? null;
  return {
    deployment,
    tier: TenantTierSchema.parse(row?.tier ?? deployment.defaultTier),
    own: overrides === null ? null : OwnLimitsSchema.parse(JSON.parse(overrides)),
  };
};

export const readStoredLimits = async (db: D1Database, tenantId: string): Promise<StoredLimits> =>
  storedOf(
    await centralDb(db)
      .select({ limits: deploymentLimits.limits, tier: tenants.tier, overrides: tenantLimitOverrides.overrides })
      .from(deploymentLimits)
      .leftJoin(tenants, eq(tenants.tenantId, tenantId))
      .leftJoin(tenantLimitOverrides, eq(tenantLimitOverrides.tenantId, tenantId))
      .get(),
  );

export const mergeOwnLimits = async (
  db: D1Database,
  tenantId: string,
  patch: LimitsPatch,
  now: number,
): Promise<void> => {
  await centralDb(db)
    .insert(tenantLimitOverrides)
    .values({ tenantId, overrides: JSON.stringify(patch), updatedAt: now })
    .onConflictDoUpdate({
      target: tenantLimitOverrides.tenantId,
      set: {
        overrides: sql`json_patch(${tenantLimitOverrides.overrides}, excluded.overrides)`,
        updatedAt: sql`excluded.updated_at`,
      },
    })
    .run();
};

export const resetOwnLimits = async (db: D1Database, tenantId: string): Promise<void> => {
  await centralDb(db).delete(tenantLimitOverrides).where(eq(tenantLimitOverrides.tenantId, tenantId)).run();
};

export const readHostLimits = async (
  db: D1Database,
  hostId: string,
): Promise<{ tenantId: string; stored: StoredLimits } | null> => {
  const row = await centralDb(db)
    .select({
      tenantId: hosts.tenantId,
      limits: deploymentLimits.limits,
      tier: tenants.tier,
      overrides: tenantLimitOverrides.overrides,
    })
    .from(hosts)
    .innerJoin(tenants, eq(tenants.tenantId, hosts.tenantId))
    .leftJoin(deploymentLimits, eq(deploymentLimits.singleton, 1))
    .leftJoin(tenantLimitOverrides, eq(tenantLimitOverrides.tenantId, hosts.tenantId))
    .where(eq(hosts.hostId, hostId))
    .get();
  return row === undefined ? null : { tenantId: row.tenantId, stored: storedOf(row) };
};

export const MAX_BODY_BYTES = 4_000_000;
export const MAX_CONFIG_BODY_BYTES = 16_000_000;
const MAX_GITHUB_WEBHOOK_BODY_BYTES = 25_000_000;

const BODY_BOUNDS: Record<string, number> = {
  "POST /v1/tenant-config/apply": MAX_CONFIG_BODY_BYTES,
  "POST /v1/tenant-config/plan": MAX_CONFIG_BODY_BYTES,
  "POST /github/webhook": MAX_GITHUB_WEBHOOK_BODY_BYTES,
};

export const bodyBoundOf = (method: string, pathname: string): number =>
  BODY_BOUNDS[`${method} ${pathname}`] ?? MAX_BODY_BYTES;
