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

type TurnFailureClass =
  | "QuotaExceeded"
  | "RuntimeInstability"
  | "Capacity"
  | "HostFailure"
  | "Credential"
  | "Configuration"
  | "StorageFailure"
  | "HarnessError"
  | "Cancelled";

export type TurnFailureRoute = { class: TurnFailureClass; direction: string };

const SEND_AGAIN = "Send the turn again; if it fails the same way again, start the session on another host.";
const RESIZE =
  "Send the turn again in smaller steps, or raise the persona's box size; if it keeps failing, move the crew member to another listed model.";

export const TURN_FAILURE_ROUTES = {
  NotClaimed: { class: "HostFailure", direction: SEND_AGAIN },
  Undelivered: {
    class: "HostFailure",
    direction: "No host claimed the turn; check the host with tumpel_host_list, then send the turn again.",
  },
  HostOffline: {
    class: "HostFailure",
    direction: "No host is online; tell your person, who brings a host back, and send the turn again then.",
  },
  HostDegraded: { class: "HostFailure", direction: SEND_AGAIN },
  HostOutOfMemory: { class: "HostFailure", direction: SEND_AGAIN },
  HostUpdating: { class: "HostFailure", direction: SEND_AGAIN },
  HostDropped: { class: "HostFailure", direction: SEND_AGAIN },
  HostRevoked: { class: "HostFailure", direction: SEND_AGAIN },
  BoxBootFailed: { class: "HostFailure", direction: SEND_AGAIN },
  BoxLost: { class: "HostFailure", direction: SEND_AGAIN },
  ImageFetchFailed: { class: "HostFailure", direction: SEND_AGAIN },
  ImageFetchTimedOut: { class: "HostFailure", direction: SEND_AGAIN },
  RateLimited: {
    class: "HostFailure",
    direction: "The host sent too many frames; send the turn again, and tell your person if it repeats.",
  },
  PoolExhausted: {
    class: "Capacity",
    direction: "The host has no room; end your turn, and send the turn again when CapacityAvailable arrives.",
  },
  PlanLimitReached: {
    class: "QuotaExceeded",
    direction:
      "Tumpel sends the turn again when the plan window resets, at the resendAt tumpel_turn_failure reads; end your turn, or move the work to another listed model now.",
  },
  NoFirstOutput: { class: "RuntimeInstability", direction: SEND_AGAIN },
  HarnessExited: { class: "RuntimeInstability", direction: SEND_AGAIN },
  HarnessExitedWithoutResult: {
    class: "RuntimeInstability",
    direction: "Send the turn again to continue it; the session's next snapshot keeps the work done so far.",
  },
  HarnessOutOfMemory: { class: "RuntimeInstability", direction: RESIZE },
  BoxDiskFull: { class: "RuntimeInstability", direction: RESIZE },
  TurnTimedOut: { class: "RuntimeInstability", direction: RESIZE },
  CredentialRefused: {
    class: "Credential",
    direction: "Tell your person, who fixes the persona's credentials; do not send the turn again until then.",
  },
  DispatchCredentialExpired: { class: "Credential", direction: "Send the turn again." },
  CredentialExpired: {
    class: "Credential",
    direction: "Tell your person, who renews the session's subscription token; do not send the turn again until then.",
  },
  CreditExhausted: {
    class: "Credential",
    direction: "Move the crew member to another listed model or provider, and tell your person, who adds credit.",
  },
  ConnectorDisconnected: {
    class: "Credential",
    direction: "Tell your person, who reconnects the connector, or start the session on a persona without it.",
  },
  RepositoryTokenRefused: {
    class: "Credential",
    direction: "Tell your person, who fixes the repository's GitHub access; the detail names the fix.",
  },
  PersonaFileUnreadable: { class: "Configuration", direction: "Tell your person, who uploads the persona file again." },
  ToolsUnsupported: {
    class: "Configuration",
    direction: "Start the session on a host whose supervisor carries tools, or on a persona without tools.",
  },
  GuestFrameTooLarge: {
    class: "Configuration",
    direction: "Shorten the prompt or the persona's files, then send the turn again.",
  },
  RepositoryCloneFailed: {
    class: "Configuration",
    direction: "Check the repository and its credential, which the detail names; send the turn again once it is fixed.",
  },
  ImageNotReleased: {
    class: "Configuration",
    direction: "Start the session with a harness version the current release carries for this host.",
  },
  StorageFailed: { class: "StorageFailure", direction: "Send the turn again." },
  SnapshotUnreadable: {
    class: "StorageFailure",
    direction: "Start a fresh session and hand the work over; this session's snapshot cannot be read.",
  },
  SnapshotNotStored: { class: "StorageFailure", direction: "Send the turn again; its work was not stored." },
  TranscriptGap: { class: "StorageFailure", direction: "Send the turn again." },
  HarnessReportedError: {
    class: "HarnessError",
    direction:
      "Read the detail; if the model or provider failed, move the crew member to another listed model, otherwise send the turn again.",
  },
  Cancelled: { class: "Cancelled", direction: "A person cancelled the turn; do not send it again unless they ask." },
} satisfies Record<TurnFailureReason, TurnFailureRoute>;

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
