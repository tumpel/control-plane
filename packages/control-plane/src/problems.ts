import { DrizzleQueryError } from "drizzle-orm";
import { BodyRefused, problem } from "./http";
import { RateLimited } from "./rate-limit.ts";
import { storageFailed } from "./storage.ts";
import { TenantSkew, tenantSkewed } from "./tenant-api.ts";

export const causeOf = (failure: unknown): unknown =>
  failure instanceof DrizzleQueryError ? (failure.cause ?? failure) : failure;

const durableObjectReset = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "durableObjectReset" in error && error.durableObjectReset === true;

export const requestFailed = (error: unknown): Response => {
  if (error instanceof BodyRefused) return error.response;
  if (error instanceof RateLimited) {
    return problem(
      429,
      {
        code: "RateLimited",
        title: "Too many requests",
        detail: error.message,
        fix: error.fix,
      },
      { "retry-after": String(error.retryAfterSeconds) },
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
