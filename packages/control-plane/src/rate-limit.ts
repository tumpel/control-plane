import { problem } from "./http";
import type { Caller } from "./identity.ts";
import { limitsOf, WEBHOOK_DELIVERIES_PER_MINUTE, writes } from "./limits.ts";
import type { RateLimitWaker } from "./rate-limit-wake.ts";
import { storageFailed } from "./storage.ts";
import { TenantLimited, type TenantRequest, type TenantResponse, TenantSkew, tenantSkewed } from "./tenant-api.ts";

export type RateLimit = { limit(options: { key: string }): Promise<{ success: boolean }> };

export type WriteRateRefusal = { writeRateLimited: string; resetsAt?: string };

type TenantStub = {
  handle(request: TenantRequest): Promise<TenantResponse>;
  handleForTenant(
    request: TenantRequest,
    writes: number,
    waker: RateLimitWaker | null,
  ): Promise<TenantResponse | WriteRateRefusal>;
};
type TenantNamespace = { getByName(name: string): TenantStub };

export type RateLimitedEnv<N extends TenantNamespace> = {
  TENANT: N;
  TENANT_READ_RATE: RateLimit;
  TENANT_WRITE_RATE: RateLimit;
  WEBHOOK_RATE: RateLimit;
  TUMPEL_LIMITS: unknown;
};

const RATE_WINDOW_SECONDS = 60;

export class RateLimited extends Error {
  readonly retryAfterSeconds: number;

  constructor(message: string, retryAfterSeconds: number) {
    super(message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

type Charge = { rate: RateLimit; perMinute: number; what: string };

const meters = new WeakMap<object, (caller: Caller, request: Request) => Promise<void>>();

export const rateLimited = <N extends TenantNamespace, E extends RateLimitedEnv<N>>(
  env: E,
  webhook: "GitHub" | "Recall" | undefined,
): E => {
  const limits = limitsOf(env);
  const charges: Record<"Request" | "Write", Charge> = webhook
    ? {
        Request: {
          rate: env.WEBHOOK_RATE,
          perMinute: WEBHOOK_DELIVERIES_PER_MINUTE,
          what: "signed webhook deliveries",
        },
        Write: { rate: env.WEBHOOK_RATE, perMinute: WEBHOOK_DELIVERIES_PER_MINUTE, what: "signed webhook deliveries" },
      }
    : {
        Request: { rate: env.TENANT_READ_RATE, perMinute: limits.readsPerMinute, what: "requests" },
        Write: { rate: env.TENANT_WRITE_RATE, perMinute: limits.writesPerMinute, what: "writing requests" },
      };
  const charged = new Map<string, Promise<void>>();
  const charge = (tenantId: string, kind: "Request" | "Write"): Promise<void> => {
    const { rate, perMinute, what } = charges[kind];
    const bucket = webhook === undefined ? tenantId : `${webhook} ${tenantId}`;
    const key = webhook === undefined ? `${kind} ${tenantId}` : bucket;
    const held = charged.get(key);
    if (held !== undefined) return held;
    const charging = rate.limit({ key: bucket }).then(({ success }) => {
      if (success) return;
      throw new RateLimited(`tenant ${tenantId} sent more than ${perMinute} ${what} in a minute`, RATE_WINDOW_SECONDS);
    });
    charged.set(key, charging);
    return charging;
  };
  let turn: { tenantId: string; waker: RateLimitWaker } | null = null;
  const wrote = new Set<string>();
  const stubOf = (tenantId: string, stub: TenantStub): TenantStub =>
    new Proxy(stub, {
      get: (target, property) => {
        if (property !== "handle") return Reflect.get(target, property);
        return async (request: TenantRequest): Promise<TenantResponse> => {
          await charge(tenantId, "Request");
          if (writes(request.operation)) await charge(tenantId, "Write");
          const counted = writes(request.operation) && webhook === undefined && !wrote.has(tenantId);
          if (counted) wrote.add(tenantId);
          const response = await target.handleForTenant(
            request,
            counted ? 1 : 0,
            turn?.tenantId === tenantId ? turn.waker : null,
          );
          if ("writeRateLimited" in response) {
            const { writeRateLimited, resetsAt } = response;
            throw new RateLimited(
              writeRateLimited,
              resetsAt === undefined ? RATE_WINDOW_SECONDS : secondsUntil(resetsAt),
            );
          }
          return response;
        };
      },
    });
  const tenants = new Proxy(env.TENANT, {
    get: (target, property) => {
      if (property !== "getByName") return Reflect.get(target, property);
      return (name: string) => stubOf(name, target.getByName(name));
    },
  });
  const limited = { ...env, TENANT: tenants };
  meters.set(limited, (caller, request) => {
    const { origin, tenantId } = caller;
    const action = `${request.method} ${new URL(request.url).pathname}`;
    turn =
      origin.kind === "Turn"
        ? { tenantId, waker: { sessionId: origin.sessionId, turnId: origin.turnId, action } }
        : null;
    return charge(tenantId, "Request");
  });
  return limited;
};

export const admitCaller = async (env: object, caller: Caller, request: Request): Promise<void> => {
  await meters.get(env)?.(caller, request);
};

const secondsUntil = (at: string): number => Math.max(1, Math.ceil((Date.parse(at) - Date.now()) / 1000));

export const limitRefused = (error: unknown): Response => {
  if (error instanceof RateLimited) {
    return problem(
      429,
      {
        code: "RateLimited",
        title: "Too many requests",
        detail: `${error.message}; nothing of this request was written`,
        fix: `Retry after ${error.retryAfterSeconds} seconds, and send fewer requests a minute`,
      },
      { "retry-after": String(error.retryAfterSeconds) },
    );
  }
  if (error instanceof TenantLimited) {
    return problem(
      429,
      {
        code: "UsageLimitReached",
        title: "Usage limit reached",
        detail: `${error.message}; nothing of this request was written`,
        fix: `Retry after ${error.refusal.resetsAt}, or move the tenant to a tier with higher limits`,
      },
      { "retry-after": String(secondsUntil(error.refusal.resetsAt)) },
    );
  }
  if (storageFailed(error)) {
    return problem(
      503,
      {
        code: "StorageFailed",
        title: "Object storage failed",
        detail: `object storage failed: ${error.message}`,
        fix: "Try again in a minute; read the resource before you send a create again",
      },
      { "retry-after": "30" },
    );
  }
  if (error instanceof TenantSkew) return tenantSkewed(error);
  console.error("UnexpectedFault", error);
  const name = error instanceof Error ? error.name : typeof error;
  return problem(500, {
    code: "UnexpectedFault",
    title: "Unexpected fault",
    detail: `the control plane met an unexpected ${name} while it served this request; the operator's logs hold the error`,
    fix: "Read the resource before you send a write again, and report the time of this request to the operator if it repeats",
  });
};
