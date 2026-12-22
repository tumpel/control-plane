import { storageFailed } from "../storage.ts";
import { TenantSkew } from "../tenant-api.ts";

const callDepthReached = (error: unknown): boolean => error instanceof Error && /subrequest depth/i.test(error.message);

export const durableObjectReset = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "durableObjectReset" in error && error.durableObjectReset === true;

export const resendable = (error: unknown): boolean =>
  error instanceof TenantSkew ||
  storageFailed(error) ||
  callDepthReached(error) ||
  durableObjectReset(error) ||
  (typeof error === "object" && error !== null && "retryable" in error && error.retryable === true);

export const refusal = (messageType: string, error: unknown): { type: "Refused"; reason: string } => ({
  type: "Refused",
  reason: `the control plane failed to handle ${messageType}: ${error instanceof Error ? error.message : String(error)}`,
});
