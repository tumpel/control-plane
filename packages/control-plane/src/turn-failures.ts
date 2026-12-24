import {
  type ProblemCodeSchema,
  type SnapshotFailureReasonSchema,
  SubscriptionPausedByRequestSchema,
  type TenantEventSchema,
  TriggerStartRefusalSchema,
  type TurnFailureReasonSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { boundedTo } from "./bounded-detail.ts";
import type { BuildFault } from "./prebuild-rules.ts";

export type TurnFailureReason = z.infer<typeof TurnFailureReasonSchema>;
type ProblemCode = z.infer<typeof ProblemCodeSchema>;
type SnapshotFailureReason = z.infer<typeof SnapshotFailureReasonSchema>;
type TriggerStartRefusal = z.infer<typeof TriggerStartRefusalSchema>;
type TenantEvent = z.infer<typeof TenantEventSchema>;

export const REPEATED_NON_TRANSIENT_FAILURE_LIMIT = 2;

type FailureClass =
  | "QuotaWithReset"
  | "QuotaWithoutNearReset"
  | "Capacity"
  | "Credential"
  | "Configuration"
  | "RuntimeInstability"
  | "HarnessError"
  | "Platform"
  | "Cancelled";

export type FailureRoute = { class: FailureClass; direction: string };

const route = (failureClass: FailureClass, direction: string): FailureRoute => ({ class: failureClass, direction });

const runtime = (direction: string): FailureRoute => route("RuntimeInstability", direction);
const platform = (direction: string): FailureRoute => route("Platform", direction);
const SEND_AGAIN = "Tumpel or its host failed, not the turn's work. Send the turn again.";

export const FAILURE_ROUTES: Record<TurnFailureReason, FailureRoute> = {
  PlanLimitReached: route(
    "QuotaWithReset",
    "The provider quota is spent until it resets. Read the turn with tumpel_turn_failure: with resendAt, Tumpel sends it again then, so end your turn; without resendAt, no resend is pending, so move the work to another listed model or send it again after the reset.",
  ),
  PoolExhausted: route(
    "Capacity",
    "The host had no room for the box. Send the turn again when CapacityAvailable arrives.",
  ),
  CreditExhausted: route(
    "QuotaWithoutNearReset",
    "The provider account is out of credit. Move the crew member to another listed model or provider.",
  ),
  CredentialRefused: route(
    "Credential",
    "The harness refused the persona's credential. Move the crew member to another listed model or provider, and tell a person to fix the secret set.",
  ),
  CredentialExpired: route(
    "Credential",
    "The subscription token expired. Move the crew member to another listed model or provider, and tell a person to renew it.",
  ),
  DispatchCredentialExpired: route(
    "Credential",
    "The offer's credential expired before a box took it. Send the turn again.",
  ),
  RepositoryTokenRefused: route(
    "Credential",
    "The turn had no repository credential. Tell a person to repair the repository connection or the persona's repository credential; the detail names the one involved.",
  ),
  ConnectorDisconnected: route(
    "Credential",
    "A connector the session lists is disconnected. Tell a person to reconnect it, or start the work on a persona without it.",
  ),
  RepositoryCloneFailed: route(
    "Configuration",
    "The box could not clone or pull the repository. Read the detail and fix what it names, then send the turn again.",
  ),
  RepositoryUnreachable: platform(
    "The box could not reach the repository host, or the clone ran out of time. The session takes the next turn, so send the turn again. If it keeps failing, read the detail and tell a person to check the host's network or the size of the repository.",
  ),
  PersonaFileUnreadable: route(
    "Configuration",
    "A persona file is unreadable. Tell a person to upload the file again before you resend.",
  ),
  ToolsUnsupported: route(
    "Configuration",
    "The host cannot carry the turn's tools. Start the work on another persona, or wait for the host to update.",
  ),
  GuestFrameTooLarge: route("Configuration", "The turn is too large to send to a box. Send a shorter prompt."),
  ImageNotReleased: route(
    "Configuration",
    "No guest image exists for this harness on the host. Move the crew member to another listed harness.",
  ),
  HarnessOutOfMemory: runtime(
    "The box ran out of memory. Set a higher boxMemoryMib with tumpel_session_patch, stop the session and send the turn again. Or send it again with lighter work, such as fewer parallel builds.",
  ),
  BoxDiskFull: runtime("The disk filled up. Resend with less output on disk, or ask a person for more boxDiskMib."),
  TurnTimedOut: runtime("The turn ran past its time limit. Split the work into smaller turns and resend."),
  HarnessExited: runtime("The harness crashed. Send the turn again, and move to another model if it keeps crashing."),
  HarnessExitedWithoutResult: runtime(
    "The harness exited without a result. Send the turn again, and move to another model if it keeps happening.",
  ),
  NoFirstOutput: runtime(
    "The harness printed nothing in time. Send the turn again; if it repeats, hand the work to a fresh session.",
  ),
  HarnessReportedError: route(
    "HarnessError",
    "The harness reported an error. Read the detail; if the provider or model is failing, move the crew member to another listed model or provider.",
  ),
  NotClaimed: platform(SEND_AGAIN),
  Undelivered: platform("No host took the turn in time. Send the turn again once a host is online."),
  HostOffline: platform("The host went offline. Send the turn again once a host is online."),
  BoxBootFailed: platform(SEND_AGAIN),
  HostDegraded: platform(SEND_AGAIN),
  SnapshotUnreadable: platform(
    "The session's snapshot is unreadable, so this session cannot resume. Hand the work to a fresh session.",
  ),
  HostOutOfMemory: platform("The host ran out of memory across its boxes. Send the turn again later."),
  TranscriptGap: platform(SEND_AGAIN),
  StorageFailed: platform(SEND_AGAIN),
  ImageFetchFailed: platform(SEND_AGAIN),
  ImageFetchTimedOut: platform(SEND_AGAIN),
  HostUpdating: platform(SEND_AGAIN),
  BoxLost: platform("The box was lost with its work since the last snapshot. Send the turn again."),
  HostDropped: platform(SEND_AGAIN),
  HostRevoked: platform("A person revoked the host. Send the turn again once another host is online."),
  SnapshotNotStored: platform("The turn's work was not saved. Send the turn again."),
  RateLimited: platform("The host sent too many frames. Send the turn again later."),
  Cancelled: route("Cancelled", "A person cancelled the turn. Do not resend it unless they ask."),
  BaseImageGone: route(
    "Configuration",
    "The repository's newest prebuild sits on a base image the tenant no longer keeps, and its configuration is now Failing. Ask the person to set the prebuild configuration Active, or start a new session with noPrebuild.",
  ),
  Evicted: route(
    "Capacity",
    "The host ran short of memory, so Tumpel evicted the box while the turn ran and kept a snapshot of its work. Send the turn again when CapacityAvailable arrives.",
  ),
};

export const routedEvent = (event: TenantEvent) =>
  event.event === "TurnFailed" ? { ...event, ...FAILURE_ROUTES[event.reason] } : event;

const GIT_FAILED = /^(?:cloning |git )/;
const ACCESS_REFUSED = /returned error: 403|HTTP 403/;
const CONNECTION_FAILED =
  /unable to access 'https?:|RPC failed|remote end hung up|early EOF|unexpected disconnect|told us to quit/;

export const cloneFailureOf = (cause: string, detail: string): "RepositoryCloneFailed" | "RepositoryUnreachable" => {
  const unreachable = cause === "TimedOut" || (CONNECTION_FAILED.test(detail) && !ACCESS_REFUSED.test(detail));
  return GIT_FAILED.test(detail) && unreachable ? "RepositoryUnreachable" : "RepositoryCloneFailed";
};

const HOST_FAULTS: readonly TurnFailureReason[] = [
  "Evicted",
  "PoolExhausted",
  "DispatchCredentialExpired",
  "NoFirstOutput",
];
const BOX_DROPPED = /^the guest connection dropped mid-turn/;
const LAYER_UNWRITTEN = /^mksquashfs .* failed/;

export const setupTurnFault = (reason: TurnFailureReason, detail: string): BuildFault =>
  FAILURE_ROUTES[reason].class === "Platform" ||
  HOST_FAULTS.includes(reason) ||
  (reason === "HarnessExited" && BOX_DROPPED.test(detail))
    ? "Host"
    : "Build";

export const layerFault = (reason: SnapshotFailureReason, detail: string): BuildFault =>
  reason === "LayerTooLarge" || LAYER_UNWRITTEN.test(detail) ? "Build" : "Host";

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
