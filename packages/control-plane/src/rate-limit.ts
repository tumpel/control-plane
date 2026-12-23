import { callOf } from "./calls.ts";
import type { SignedInCaller } from "./identity.ts";
import { limitsOf, spendsWriteRate, WEBHOOK_DELIVERIES_PER_MINUTE } from "./limits.ts";
import type { RateLimitWaker } from "./rate-limit-wake.ts";
import type { ClientCall, SignedInClient } from "./soft-limit.ts";
import type { TenantRequest, TenantResponse } from "./tenant-api.ts";

export type RateLimit = { limit(options: { key: string }): Promise<{ success: boolean }> };

export type WriteRateRefusal = { writeRateLimited: string; resetsAt?: string };

type TenantStub = {
  handle(request: TenantRequest): Promise<TenantResponse>;
  handleForTenant(
    request: TenantRequest,
    writes: number,
    waker: RateLimitWaker | null,
    by: ClientCall | null,
    counted: number,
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

export type Sender = { tenantId: string; client?: SignedInClient; turnId?: string };

type Meter = {
  sender: Sender | null;
  admit(caller: SignedInCaller, request: Request): Promise<void>;
};

const meters = new WeakMap<object, Meter>();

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
  let admitted: { tenantId: string; by: ClientCall; waker: RateLimitWaker | null } | null = null;
  const wrote = new Set<string>();
  const stubOf = (tenantId: string, stub: TenantStub): TenantStub =>
    new Proxy(stub, {
      get: (target, property) => {
        if (property !== "handle") return Reflect.get(target, property);
        return async (request: TenantRequest): Promise<TenantResponse> => {
          await charge(tenantId, "Request");
          const write = spendsWriteRate(request.operation);
          if (write) await charge(tenantId, "Write");
          const counted = write && !wrote.has(tenantId);
          if (counted) wrote.add(tenantId);
          const own = admitted?.tenantId === tenantId ? admitted : null;
          const response = await target.handleForTenant(
            request,
            counted && webhook === undefined ? 1 : 0,
            own?.waker ?? null,
            own?.by ?? null,
            counted ? 1 : 0,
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
  meters.set(limited, {
    sender: null,
    admit: ({ origin, tenantId, client }, request) => {
      const { pathname } = new URL(request.url);
      admitted = {
        tenantId,
        by: { client, call: callOf(request.method, pathname) },
        waker:
          origin.kind === "Turn"
            ? { sessionId: origin.sessionId, turnId: origin.turnId, action: `${request.method} ${pathname}` }
            : null,
      };
      return charge(tenantId, "Request");
    },
  });
  return limited;
};

export const nameSender = (env: object, sender: Sender): void => {
  const meter = meters.get(env);
  if (meter !== undefined) meter.sender = sender;
};

export const senderOf = (env: object): Sender | null => meters.get(env)?.sender ?? null;

export const nameCaller = (env: object, { tenantId, client, origin }: SignedInCaller): void =>
  nameSender(env, { tenantId, client, ...(origin.kind === "Turn" ? { turnId: origin.turnId } : {}) });

export const admitCaller = async (env: object, caller: SignedInCaller, request: Request): Promise<void> => {
  await meters.get(env)?.admit(caller, request);
};

export const secondsUntil = (at: string): number => Math.max(1, Math.ceil((Date.parse(at) - Date.now()) / 1000));
