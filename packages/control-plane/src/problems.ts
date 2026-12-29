import { durableObjectReset } from "./channel/failure.ts";
import { BodyRefused, problem } from "./http";
import { RateLimited, secondsUntil } from "./rate-limit.ts";
import { storageFailed } from "./storage.ts";
import { TenantLimited, TenantSkew, tenantSkewed } from "./tenant-api.ts";
import { clockUntold } from "./tenant-due.ts";

export const requestFailed = (error: unknown): Response => {
  if (error instanceof BodyRefused) return error.response;
  if (error instanceof RateLimited) {
    return problem(
      429,
      {
        code: "RateLimited",
        title: "Too many requests",
        detail: error.message,
        fix: "Send the same request again after that time. An Owner reads and raises the limits with /v1/limits",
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
  if (clockUntold(error)) {
    console.error(error.message);
    return problem(
      503,
      {
        code: "UnexpectedFault",
        title: "The clock did not answer",
        detail: "the change is stored, but the clock did not take the time at which its work is due",
        fix: "Try again in a minute; read the resource before you send a create again",
      },
      { "retry-after": "30" },
    );
  }
  if (error instanceof TenantSkew) return tenantSkewed(error);
  if (durableObjectReset(error)) {
    console.error(`DurableObjectReset: ${String(error)}`, error);
    return problem(
      503,
      {
        code: "UnexpectedFault",
        title: "Restarted during the request",
        detail: "the control plane restarted while it served this request, so it may have done only part of it",
        fix: "Try again in a minute; read the resource before you send a write again",
      },
      { "retry-after": "30" },
    );
  }
  console.error("UnexpectedFault", error);
  const name = error instanceof Error ? error.name : typeof error;
  return problem(500, {
    code: "UnexpectedFault",
    title: "Unexpected fault",
    detail: `the control plane met an unexpected ${name} while it served this request; the operator's logs hold the error`,
    fix: "Read the resource before you send a write again, and report the time of this request to the operator if it repeats",
  });
};
