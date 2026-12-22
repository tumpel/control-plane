import { storageFailed } from "../storage.ts";
import { TenantSkew } from "../tenant-api.ts";
import type { HostMessage } from "./protocol.ts";

const HANDLED_TWICE_SAFELY: ReadonlySet<HostMessage["type"]> = new Set([
  "TurnLines",
  "TurnClaim",
  "BoxGone",
  "BoxSuspended",
]);

export const durableObjectReset = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "durableObjectReset" in error && error.durableObjectReset === true;

export const predatesAskedSnapshots = (error: unknown): boolean =>
  error instanceof TypeError && error.message.includes('does not implement the method "askedSnapshots"');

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
