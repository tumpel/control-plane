import { DrizzleQueryError } from "drizzle-orm";
import { storageFailed } from "../storage.ts";
import { TenantSkew } from "../tenant-api.ts";
import type { HostMessage } from "./protocol.ts";

const HANDLED_TWICE_SAFELY: ReadonlySet<HostMessage["type"]> = new Set([
  "TurnLines",
  "TurnClaim",
  "TurnComplete",
  "TurnFailed",
  "TurnSteerDelivered",
  "BoxGone",
  "BoxSuspended",
]);

export const causeOf = (failure: unknown): unknown =>
  failure instanceof DrizzleQueryError ? (failure.cause ?? failure) : failure;

export const durableObjectReset = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "durableObjectReset" in error && error.durableObjectReset === true;

export const resendable = (error: unknown, messageType: HostMessage["type"]): boolean =>
  HANDLED_TWICE_SAFELY.has(messageType) ||
  durableObjectReset(error) ||
  error instanceof TenantSkew ||
  storageFailed(error) ||
  (typeof error === "object" && error !== null && "retryable" in error && error.retryable === true);

export const refusal = (messageType: string, error: unknown): { type: "Refused"; reason: string } => ({
  type: "Refused",
  reason: `the control plane failed to handle ${messageType}: ${error instanceof Error ? error.message : String(error)}`,
});
