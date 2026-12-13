import {
  type ProblemCodeSchema,
  SubscriptionPausedByRequestSchema,
  TriggerStartRefusalSchema,
  type TurnFailureReasonSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { boundedTo } from "./bounded-detail.ts";

export type TurnFailureReason = z.infer<typeof TurnFailureReasonSchema>;
type ProblemCode = z.infer<typeof ProblemCodeSchema>;
type TriggerStartRefusal = z.infer<typeof TriggerStartRefusalSchema>;

export const REPEATED_NON_TRANSIENT_FAILURE_LIMIT = 2;
export const REPEATED_CAPACITY_FAILURE_LIMIT = 10;

const NON_TRANSIENT_FAILURE_CODES: Partial<Record<TurnFailureReason, ProblemCode>> = {
  RepositoryCloneFailed: "RepositoryUnreadable",
  CredentialRefused: "NoCredential",
  CredentialExpired: "CredentialExpired",
  CreditExhausted: "NoCredential",
  ConnectorDisconnected: "ConnectorDisconnected",
  ImageNotReleased: "ImageNotReleased",
  PersonaFileUnreadable: "InvalidRequest",
  ToolsUnsupported: "InvalidRequest",
  GuestFrameTooLarge: "InvalidRequest",
};

export const advancesStreak = (reason: TurnFailureReason): boolean => NON_TRANSIENT_FAILURE_CODES[reason] !== undefined;

export const capacityFailure = (reason: TurnFailureReason): boolean =>
  reason === "PlanLimitReached" || reason === "PoolExhausted";

export const nonTransientPauseMessage = (reason: TurnFailureReason, turnId: string, detail: string): string =>
  boundedTo(
    SubscriptionPausedByRequestSchema.shape.message.maxLength,
    `Paused after repeated ${reason} turn failures on turn ${turnId}: ${detail}`,
  );

export const triggerFailureRefusal = (
  reason: TurnFailureReason,
  turnId: string,
  detail: string,
): TriggerStartRefusal => ({
  code:
    reason === "RepositoryTokenRefused" ? "GitHubRefused" : (NON_TRANSIENT_FAILURE_CODES[reason] ?? "InvalidRequest"),
  detail: boundedTo(
    TriggerStartRefusalSchema.shape.detail.maxLength,
    `Schedule paused after repeated ${reason} turn failures on turn ${turnId}: ${detail}`,
  ),
});
