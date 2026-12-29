export const WAKE_TRIGGER_LIMITS = { Session: { soft: 18, hard: 30 }, Tenant: { soft: 70, hard: 120 } } as const;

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
