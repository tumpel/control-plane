import { DurableObject } from "cloudflare:workers";
import type { BoxRetentionSchema, ServeConnectorTokenResultSchema } from "@tumpel/schemas";
import {
  CredentialHandoverSchema,
  HarnessSchema,
  type PatchSessionTagsResultSchema,
  PrebuildConfigurationStateSchema,
  type PrebuildFailingReasonSchema,
  type PrebuildFailurePhaseSchema,
  type SessionIssueSchema,
  SessionPrebuildLayerSchema,
  SessionSchema,
  type SessionStartSchema,
  SessionStateSchema,
  SessionSummarySchema,
  type SessionTagsOverLimitSchema,
  type SessionTagsPatchSchema,
  SnapshotSchema,
  type StartedSessionFromIssueSchema,
  type StartedSessionSchema,
  type StartPrebuildFailedSchema,
  type StartPrebuildFailingSchema,
  type SteerSchema,
  StopFailureSchema,
  TurnFailedEventSchema,
  TurnFailureSchema,
  type TurnImageSchema,
  TurnOfferSchema,
  TurnSchema,
  type TurnSenderSchema,
  type TurnSendSchema,
  TurnSummarySchema,
} from "@tumpel/schemas";
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  ne,
  notExists,
  or,
  sql as query,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { z } from "zod";
import { errorOf } from "./backoff.ts";
import { boundedTo, turnFailureDetail } from "./bounded-detail.ts";
import { HOLDS_CHANNEL_PROTOCOL, holdsAt, preparedOffer } from "./channel/control.ts";
import type {
  BootImage,
  BoxHold,
  BoxOrder,
  DispatchConnector,
  HostDiskFree,
  HostMessage,
  HostReportedHealth,
  PersonaFileDownload,
  PreparedClaudeSetup,
  PreparedOffer,
  ReportedUsage,
  SnapshotDownload,
  StoredClaudeSetupCode,
  StoredClaudeSetupOffer,
  StoredControlMessage,
  TurnReady,
} from "./channel/protocol.ts";
import {
  ANTIGRAVITY_CHANNEL_PROTOCOL,
  LINE_CHANNEL_PROTOCOL,
  PREBUILD_CHANNEL_PROTOCOL,
  SIGNED_CHANNEL_PROTOCOL,
  UNNAMED_MODEL_CHANNEL_PROTOCOL,
} from "./channel/protocol.ts";
import { SIZED_SETUP_BOX } from "./claude-setup.ts";
import { harnessResultOf, type ReportedCost } from "./compact.ts";
import { TURN_TOKEN_PURPOSE, turnToken } from "./connector-oauth.ts";
import {
  connectorUses,
  downConnectorNotice,
  personaConnectorIds,
  RECALL_CONNECTOR_NAME,
  releaseConnectorCredentials,
} from "./connector-rows.ts";
import { accessTokenExpiry } from "./credential-file.ts";
import { credentialProblem, type SecretMember } from "./credentials.ts";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { inJsonList, rowId, singleRow } from "./db/values.ts";
import { deployDraining, type RunningTurns } from "./deploy-drain";
import { generateDataKey, seal, unseal } from "./envelope.ts";
import { type FoldCandidate, foldPrompts, type PromptFragment } from "./fold-prompt.ts";
import {
  AGENT_SCOPE,
  botLogin,
  botUserId,
  CONTENTS_READ,
  type CommitIdentity,
  commitIdentity,
  type GitHubAnswer,
  type GitHubRepository,
  githubRepository,
  type Installation,
  type Minted,
  mintInstallationToken,
  mintOwnerTokens,
  type OwnerToken,
  type Permissions,
  REPOSITORY_TOKEN,
  type RepositoryCredentialSource,
  repositoryCredential,
  type TokenScope,
  uncovered,
  withOwnerTokens,
} from "./github.ts";
import { appKey, installationOn, installationsOf, storeBotUserId, storedApp } from "./github-store.ts";
import { gitHubAccounts } from "./github-tokens.ts";
import { defaultEntry, GOAL_FOLDS, GOAL_TURN_CAP, type HarnessCatalogEntry, MODEL_SETTINGS } from "./harness-catalog";
import {
  type CredentialRefusal,
  dispatchVariables,
  harnessCredentialOf,
  type ModelRefusal,
  unsupportedModel,
} from "./harness-credentials.ts";
import {
  type HostEntry,
  type HostRecord,
  hostOf,
  listHosts,
  markHostRevoked,
  type OfferSent,
  supportsAntigravityGuest,
  takesPrebuildGuest,
  takesUnnamedModelGuest,
  withReportedHealth,
} from "./hosts";
import { newId, turnSnapshotIdOf } from "./id.ts";
import type { Env } from "./index";
import { keyStoreOf } from "./key-store.ts";
import { metricSink } from "./metrics-sink.ts";
import { CHANGE_MERGED_METRIC, changeMergedPointOf } from "./metrics-store.ts";
import {
  CREATED_ORDER,
  cursorPosition,
  keyset,
  orderedBy,
  PAGE_LIMIT,
  pageItems,
  pageOf,
  searched,
  TIMESTAMP_ORDER,
  textMatches,
} from "./paging.ts";
import { personaFileKey } from "./persona-files";
import {
  HARNESS_DEFAULT,
  type ModelSource,
  modelIn,
  namedModel,
  type RunModel,
  runsAlike,
  SettingsUnreadError,
} from "./persona-model.ts";
import {
  type BoxSize,
  DISK_ALLOWANCE_MIB,
  degradedOnly,
  diskHeadroomMib,
  diskWakeMib,
  type HeldBox,
  HOST_PRESSURE_FLOOR_MIB,
  type HostHeadroom,
  type ImageAvailability,
  keepsPausedWait,
  type NeverPlaceableCause,
  neverPlaceable,
  type Placement,
  placeOn,
  placeSession,
  pressureKind,
  pressureOn,
  type ReportedHostUsage,
  refusedAction,
  roomFreed,
  sessionFreesRoom,
  shortOf,
  type Unplaceable,
} from "./placement";
import {
  type BuildFault,
  bootChoice,
  checkoutLayer,
  type LayerAbsence,
  PREBUILD_ARCHITECTURE,
  SETUP_MODEL,
} from "./prebuild-rules.ts";
import { signerOf } from "./presign";
import {
  type PromptText,
  promptKey,
  promptText,
  putPrompt,
  type Shown,
  type StoredPrompt,
  shownText,
  type Texts,
  turnPromptKey,
} from "./prompts.ts";
import {
  keepRefusedWake,
  noticeCompleted,
  noticeOf,
  noticeQueued,
  refusedWakeNames,
  refusedWakesPrompt,
  waitingNotice,
} from "./refused-wakes.ts";
import {
  bootArchitectures,
  bootFor,
  bootImage,
  bootOnDisk,
  type DiskImage,
  DiskImageSchema,
  diskImageKeys,
  type HostArchitecture,
  type ReleaseBaseImage,
  readRelease,
} from "./releases";
import {
  type HeldMember,
  type MemberRow,
  resolveSecretUnion,
  type SecretSetBinding,
  type SecretSetKeysRead,
  type SecretSetUnionRefused,
  type SecretUnion,
  storedKeys,
  toMember,
  unreadableSecretSet,
} from "./secret-members.ts";
import {
  type LifecycleStep,
  type LifecycleTimeouts,
  NEXT_STEP,
  personaTimeouts,
  type ResolvedLifecycle,
  resolveLifecycle,
  stepDue,
  tenantTimeouts,
} from "./session-lifecycle.ts";
import { drawSessionName } from "./session-names.ts";
import { placedStatuses, queuedStartIds, queuedStatus } from "./session-statuses.ts";
import { why } from "./sessions.ts";
import { presenceGraceMs, settingsOf, turnCredentialSeconds } from "./settings";
import {
  draftKey,
  draftPartObjects,
  indexKey,
  LAYER_SNAPSHOT_PATH,
  LEGACY_SNAPSHOT_PATH,
  legacySnapshot,
  packKey,
  packListKey,
  packsPrefix,
  packsPrefixKey,
  STORE_DELETE_BATCH,
} from "./snapshot-keys.ts";
import { storageFailed } from "./storage.ts";
import { clearSupersededFailure, forgetSupervisorUpdates, type SupervisorUpdateMessage } from "./supervisor-updates";
import { armTenantAlarm, ringTenantAlarm } from "./tenant-alarm.ts";
import type { TenantInput, TenantResult, Unprocessed } from "./tenant-api.ts";
import { ClockNotes } from "./tenant-due.ts";
import { type NewTenantEvent, storedPayload } from "./tenant-events.ts";
import { type HostLink, online, requestSignedAt, SignedHost } from "./tenant-hosts.ts";
import { type Given, HostLine, type LineTurn, PROMPT_ON_HOST, type Question } from "./tenant-line.ts";
import {
  bootOf,
  emptySessionDetails,
  emptyTurnDetails,
  type FailedSnapshot,
  inFlight,
  isHead,
  liveName,
  nextBoxMemoryMib,
  reachedHost,
  reservedMibOf,
  type SessionDetails,
  type SessionRecord,
  type SnapshotRequest,
  type StoredSnapshot,
  type SubscriptionRecord,
  TenantRecords,
  type TriggerFiring,
  type TurnDetails,
  type TurnRecord,
  toBoot,
  toBoxMemory,
  toNextBox,
  UNKNOWN_SESSION_STATES,
  withBoot,
} from "./tenant-records.ts";
import { CollectedWork } from "./tenant-work.ts";
import {
  chunkKey,
  chunksAfter,
  deletePrefix,
  resultMetadata,
  type TranscriptCursor,
  transcriptPrefix,
} from "./transcript";
import { cloneFailureOf, layerFault, advancesStreak as reasonAdvancesStreak, setupTurnFault } from "./turn-failures.ts";
import { usedMibOf } from "./turn-memory.ts";
import { costBasisOf } from "./turn-metrics.ts";
import { mintTurnToken, TUMPEL_CONNECTOR_ID, TURN_TOKEN_SIGNING_PURPOSE } from "./turn-token.ts";
import {
  addOutcome,
  closeTranscript,
  encodeLines,
  fitted,
  forgetTranscripts,
  openTranscript,
  readLines,
  type SentLines,
  type StoredLines,
  sessionFiles,
  storeLines,
  type TurnOutcome,
  type TurnTranscript,
  tellFollowers,
  transcriptOf,
} from "./turn-transcripts.ts";

export type Session = z.infer<typeof SessionSchema>;
export type Turn = z.infer<typeof TurnSchema> & Pick<Shown, "promptFile">;
export type TurnSend = z.infer<typeof TurnSendSchema>;
export type TurnFailure = z.infer<typeof TurnFailureSchema>;
type TurnImage = z.infer<typeof TurnImageSchema>;
type TurnSummary = z.infer<typeof TurnSummarySchema>;

interface HostUsageListing {
  where: SQL | undefined;
  orderBy: SQL[];
  limit: number;
}

const HOST_USAGE_ORDER = { Created: "createdAt", Updated: "heardAt" } as const;
export type Snapshot = z.infer<typeof SnapshotSchema>;
export type CredentialHandover = z.infer<typeof CredentialHandoverSchema>;
export type SessionStart = z.infer<typeof SessionStartSchema>;
export type StartedSession = z.infer<typeof StartedSessionSchema>;
export type StartedSessionFromIssue = z.infer<typeof StartedSessionFromIssueSchema>;
type BoxRetention = z.infer<typeof BoxRetentionSchema>;
type ConnectorTokenServed = z.infer<typeof ServeConnectorTokenResultSchema>["served"];
export type SessionIssue = z.infer<typeof SessionIssueSchema>;
export type IssueOfSession = Omit<SessionIssue, "sessionId">;
type TurnFailureReason = TurnFailure["reason"];
type SessionState = Session["state"];
export type StopFailure = z.infer<typeof StopFailureSchema>;
export type TurnSettled =
  | { kind: "Completed"; sessionId: string; turnId: string }
  | {
      kind: "Failed";
      sessionId: string;
      turnId: string;
      reason: TurnFailureReason;
      detail: string;
      advancesStreak: boolean;
    };
type IdentityAnswer =
  | { kind: "Identity"; identity: CommitIdentity }
  | { kind: "Refused"; detail: string; nonTransient: boolean };

export type NewSession = Omit<TenantInput<"startSession">["input"], "hosts">;

export type SessionFilter = TenantInput<"listSessions">["filter"];
type SessionStartedBy = Session["startedBy"];
type TurnSender = z.infer<typeof TurnSenderSchema>;
export type SentBy =
  | SessionStartedBy
  | TurnSender
  | { kind: "ControlPlane" }
  | { kind: "WakeNotice"; wakeNames: string[] };
type SessionTagsPatch = z.infer<typeof SessionTagsPatchSchema>;
type PatchTags = z.infer<typeof PatchSessionTagsResultSchema>["tagged"];
type PatchSession = TenantResult<"patchSession">["patched"];

export const SESSION_TAG_LIMIT = 16;

export type ReleaseUnreadable = { kind: "ReleaseUnreadable"; detail: string };

export type SetupBuild = {
  prebuildId: string;
  headSha: string;
  prebuildConfigurationId: string;
  secretSets: SecretSetBinding[];
  base: ReleaseBaseImage | null;
};

type PrebuildFailurePhase = z.infer<typeof PrebuildFailurePhaseSchema>;
type StartPrebuildRefused = z.infer<typeof StartPrebuildFailingSchema> | z.infer<typeof StartPrebuildFailedSchema>;
type FailingReason = z.infer<typeof PrebuildFailingReasonSchema>;
type BootLayer = {
  prebuildId: string;
  layerDigest: string;
  keyInputDigest: string;
  storageKey: string;
  base: ReleaseBaseImage;
};
type BootDecision =
  | { kind: "Layer"; layer: BootLayer }
  | { kind: "Plain"; reason: LayerAbsence; detail: string }
  | { kind: "BaseImageGone"; prebuildConfigurationId: string; detail: string };
type OfferedBoot = Exclude<BootDecision, { kind: "BaseImageGone" }>;

const offeredBoot = (boot: OfferedBoot): TurnDetails["offeredBoot"] => {
  if (boot.kind === "Plain") return boot;
  const { prebuildId, layerDigest, keyInputDigest } = boot.layer;
  return { kind: "Layer", layer: { prebuildId, layerDigest, keyInputDigest } };
};

type StoredBase = { baseDigest: string; kernelDigest: string | null; manifestDigest: string | null };

const keptBase = (stored: StoredBase | undefined): ReleaseBaseImage | null =>
  stored === undefined || stored.kernelDigest === null || stored.manifestDigest === null
    ? null
    : {
        architecture: PREBUILD_ARCHITECTURE,
        imageDigest: stored.baseDigest,
        kernelDigest: stored.kernelDigest,
        manifestDigest: stored.manifestDigest,
      };

const SETUP_PERSONA_NAME = "prebuild setup";

const absenceDetail = (reason: LayerAbsence, repository: string, hostName: string): string => {
  const details: Record<LayerAbsence, string> = {
    BuildsPrebuild: `the session builds a prebuild of ${repository}, so its box starts from the base image alone`,
    HostNotAmd64: `host ${hostName} is not ${PREBUILD_ARCHITECTURE}, and prebuilds build on ${PREBUILD_ARCHITECTURE} alone; run the session on an ${PREBUILD_ARCHITECTURE} host to boot the prebuild`,
    HostOutdated: `the supervisor of host ${hostName} predates the prebuild checkout report; update the supervisor to boot the prebuild`,
    NotOnboarded: `the tenant has no prebuild configuration for ${repository}; onboard it to boot a prebuild`,
    Pending: `the prebuild configuration of ${repository} is Pending: its first build has not succeeded yet`,
    Inactive: `the prebuild configuration of ${repository} is Inactive; set it Active to boot its prebuild`,
    Failing: `the prebuild configuration of ${repository} is Failing; fix what it names and set it Active`,
    Failed: `the prebuild configuration of ${repository} is Failed; fix what it names and set it Active`,
    NoPrebuildYet: `the prebuild configuration of ${repository} is Active but has no successful prebuild on the base image of this box`,
    NoPrebuildRequested: "the session started with noPrebuild, so every box it boots takes the plain base image",
  };
  return details[reason];
};

type ReadToken = { kind: "Token"; token: string } | { kind: "Refused"; detail: string };

export type Started<T> =
  | { kind: "Started"; started: T }
  | { kind: "Draining" }
  | { kind: "NeverPlaceable"; cause: NeverPlaceableCause }
  | { kind: "ConnectorDisconnected"; names: string[] }
  | ReleaseUnreadable
  | StartPrebuildRefused;

export type SessionStarted<T> =
  | Started<T>
  | z.infer<typeof SessionTagsOverLimitSchema>
  | SecretSetUnionRefused
  | Extract<Sent, { kind: "Unplaced" }>
  | { kind: "CredentialRefused"; personaId: string; refusal: CredentialRefusal | ModelRefusal };

type ImageLookup = { kind: "Read"; image: ImageAvailability } | ReleaseUnreadable;

export type Sent =
  | { kind: "Sent"; turn: Turn }
  | { kind: "Draining" }
  | { kind: "Stranded"; missingTurnIds: string[] }
  | { kind: "Unplaced"; hosts: Unplaceable[]; refusal?: string }
  | { kind: "ConnectorDisconnected"; names: string[] }
  | ReleaseUnreadable
  | { kind: "NotFound" }
  | { kind: "Archived" }
  | { kind: "Failed"; reason: TurnFailureReason; detail: string }
  | { kind: "CredentialRefused"; personaId: string; refusal: CredentialRefusal | ModelRefusal }
  | SecretSetUnionRefused;

type SendRefusal = Exclude<Sent, { kind: "Sent" }>;

export type ReleaseCode = Extract<NewTenantEvent, { event: "CapacityAvailable" }>["code"];

export type Launch = { box: BoxSize; architectures: HostArchitecture[] } | { hostId: string };

export type SendRefusedBy = (
  launch: Launch,
  session: Pick<SessionRow, "session_id" | "persona_id" | "model" | "model_source">,
  refused: Extract<Sent, { kind: "Unplaced" | "Stranded" }>,
) => void;

export type Claim = () => SendRefusal | null;

type Steer = z.infer<typeof SteerSchema>;
type CredentialHolder = NonNullable<TurnDetails["handovers"][number]["holder"]>;

type SteerState = Steer["state"];
export type SteerSent =
  | { kind: "Sent"; steer: Steer }
  | { kind: "NotFound" }
  | { kind: "NotRunning"; state: Turn["state"] }
  | { kind: "HostSilent"; host: string; steerId: string }
  | { kind: "Unsupported"; detail: string };

export type CancelTurn =
  | { kind: "Cancelled"; turn: Turn }
  | { kind: "NotFound" }
  | { kind: "NotWaiting"; state: Turn["state"] };

export type Stop =
  | { kind: "Stopping"; session: Session }
  | { kind: "NotFound" }
  | { kind: "InFlight"; turnId: string }
  | { kind: "CancelUnspoken"; turnId: string; host: string }
  | { kind: "Archived" };

export type Archive =
  | { kind: "Archived"; session: Session }
  | { kind: "NotFound" }
  | { kind: "NotStopped"; state: SessionState };

export type SessionDeleted = { kind: "Deleted"; triggerIds: string[] } | Exclude<Archive, { kind: "Archived" }>;

type SessionRow = {
  session_id: string;
  name: string | null;
  principal_id: string;
  host_id: string;
  box_id: string;
  persona_id: string;
  repository: string;
  harness: string;
  harness_version: string;
  model: string;
  model_source: ModelSource;
  state: string;
  last_line_seq: number;
  endpoint: string;
  box_memory_mib: number;
  next_box_memory_mib: number;
  box_disk_mib: number;
  box_retention: BoxRetention;
  created_at: number;
  updated_at: number;
  details: SessionDetails;
};

type PersonaRow = {
  name: string;
  boxMemoryMib: number;
  boxDiskMib: number;
  boxRetention: BoxRetention;
  tumpelMcp: boolean;
};

type SessionPersona = {
  personaId: string;
  name: string;
  tumpelMcp: boolean;
};

export type OfferedPrompt = { kind: "Composed"; prompt: string } | { kind: "Uncomposable"; cause: string };
export type FragmentPrompt = { kind: "Composed"; prompt: string; commit?: () => void } | { kind: "Uncomposable" };

export type TurnRow = {
  turn_id: string;
  session_id: string;
  host_id: string;
  box_id: string;
  prompt: string;
  goal: string | null;
  model: string;
  model_source: ModelSource;
  warning: string | null;
  state: string;
  offer_sent: number;
  line_count: number;
  created_at: number;
  updated_at: number;
  reason: string | null;
  detail: string | null;
  failed_at: string | null;
  cost_basis: string;
  cost_micro_usd: number;
  takes_steers: boolean;
  reserved_mib: number | undefined;
  details: TurnDetails;
};

const storedDiskFree = ({
  disk_available_mib,
  disk_floor_mib,
}: {
  disk_available_mib: number | null;
  disk_floor_mib: number | null;
}): HostDiskFree =>
  disk_available_mib === null || disk_floor_mib === null
    ? { state: "NotReported" }
    : { state: "Reported", diskAvailableMib: disk_available_mib, diskFloorMib: disk_floor_mib };

const SESSION_NAME_DRAWS = 10;
const drawName = (take: (name: string) => boolean): string | null => {
  for (let draw = 0; draw < SESSION_NAME_DRAWS; draw++) {
    const name = drawSessionName();
    if (take(name)) return name;
  }
  return null;
};

type HeardReport = { heard_at: number; channel_protocol: number; present: number };

export type HostReport = {
  boxCapacity: number;
  channelProtocol: number;
  usage: ReportedUsage;
  diskFree: HostDiskFree;
  now: number;
};

type TurnSpan = { first: number; last: number };

type RunningTail = {
  span: TurnSpan | null;
  last: number;
  outcome: TurnOutcome;
  row: TurnTranscript | null;
};

type EndedTranscript = { lineCount: number; lastLineSeq: number; cost: ReportedCost };

type SnapshotStored = {
  now: number;
  completes: boolean;
  next: string | null;
  queued: boolean;
};

const withChunk = (tail: RunningTail, { first, last }: TurnSpan, outcome: TurnOutcome): RunningTail => ({
  span:
    tail.span === null
      ? { first, last }
      : { first: Math.min(tail.span.first, first), last: Math.max(tail.span.last, last) },
  last: Math.max(tail.last, last),
  outcome: addOutcome(tail.outcome, outcome),
  row: null,
});

const tailOf = (row: TurnTranscript): RunningTail => ({
  span: { first: row.firstLineSeq, last: row.lastLineSeq },
  last: row.lastLineSeq,
  outcome: row.outcome,
  row,
});

const sumOf = <Each>(each: readonly Each[], amount: (one: Each) => number): number =>
  each.reduce((sum, one) => sum + amount(one), 0);

const linesIn = (tail: RunningTail): number => (tail.span === null ? 0 : tail.span.last - tail.span.first + 1);

type StoredSnapshotRow = Pick<StoredSnapshot, "snapshotId" | "snapshotSeq" | "storageKey">;

export const toSessionRow = (session: SessionRecord): SessionRow => ({
  session_id: session.sessionId,
  name: session.details.name ?? null,
  principal_id: session.principalId,
  host_id: session.hostId,
  box_id: session.boxId,
  persona_id: session.personaId,
  repository: session.repository,
  harness: session.harness,
  harness_version: session.harnessVersion,
  model: session.model,
  model_source: session.details.modelSource,
  state: session.state,
  last_line_seq: session.lastLineSeq,
  endpoint: session.details.endpoint,
  box_memory_mib: session.boxMemoryMib,
  next_box_memory_mib: nextBoxMemoryMib(session),
  box_disk_mib: session.boxDiskMib,
  box_retention: session.details.boxRetention,
  created_at: session.createdAt,
  updated_at: session.updatedAt,
  details: session.details,
});

const toTurnRow = (turn: TurnRecord, offering = false): TurnRow => ({
  turn_id: turn.turnId,
  session_id: turn.sessionId,
  host_id: turn.hostId,
  box_id: turn.boxId,
  prompt: turn.prompt,
  goal: turn.details.goal ?? null,
  model: turn.details.model,
  model_source: turn.details.modelSource,
  warning: turn.details.warning ?? null,
  state: turn.state,
  offer_sent: Number(offering || reachedHost(turn)),
  line_count: turn.lineCount,
  created_at: turn.createdAt,
  updated_at: turn.updatedAt,
  reason: turn.details.failure?.reason ?? null,
  detail: turn.details.failure?.detail ?? null,
  failed_at: turn.details.failure?.failedAt ?? null,
  cost_basis: turn.costBasis,
  cost_micro_usd: turn.costMicroUsd,
  takes_steers: turn.takesSteers === 1,
  reserved_mib: reservedMibOf(turn),
  details: turn.details,
});

const withText = (turn: TurnRow, texts: Texts): TurnRow => {
  if (turn.prompt !== "") return turn;
  const text = texts.get(turn.turn_id);
  if (text === undefined) throw new Error(`turn ${turn.turn_id} is composed before its prompt was read`);
  return { ...turn, prompt: text.prompt, goal: text.goal ?? null };
};

const keptBox = ({ boxId, details, retainedDiskBytes }: SessionRecord): { bytes: number; retainedAt: number } | null =>
  details.suspendedBox?.boxId === boxId
    ? { bytes: retainedDiskBytes, retainedAt: details.suspendedBox.retainedAt }
    : null;

const unresolved = ({ lastTurnAt, details }: SessionRecord, failedAt: number): boolean =>
  failedAt >= lastTurnAt && !details.snapshots.some(({ updatedAt }) => updatedAt > failedAt);

const stopFailed = (session: SessionRecord): boolean =>
  session.details.stopFailures.some(({ createdAt }) => unresolved(session, createdAt));

const evictionFailed = (session: SessionRecord): boolean =>
  stopFailed(session) || session.details.snapshotFailures.some(({ createdAt }) => unresolved(session, createdAt));

const seenAt = (session: SessionRecord, running: TurnRecord | null): number =>
  Math.max(session.updatedAt, running?.updatedAt ?? 0);

const layerStored = ({ state, details }: TurnRecord): boolean => details.model === SETUP_MODEL && state === "Completed";

const snapshotHeld = (session: SessionRecord, turn: TurnRecord): boolean =>
  layerStored(turn) || session.details.snapshots.some((snapshot) => snapshot.turnId === turn.turnId);

const heldSnapshots = ({ details }: SessionRecord): (StoredSnapshot | FailedSnapshot)[] => [
  ...details.snapshots.filter(({ replaced }) => replaced !== true),
  ...details.snapshotFailures,
];

const ON_HOST = ["Starting", "Running", "Idle", "Stopping", "Suspended"];

const RECALL_TOKEN_VARIABLE = "CDE_CONNECTOR_RECALL";
const RECALL_ENDPOINT_VARIABLE = "RECALL_ENDPOINT";
const IN_FLIGHT = ["Offered", "Running"];
const BUSY = ["Running", "Stopping"];
const MIB = 1024 ** 2;

export type TenantHostMessage = Exclude<HostMessage, SupervisorUpdateMessage | TurnReady>;
export type SessionHostMessage = Exclude<TenantHostMessage, { type: "ClaudeSetupBoxUrl" | "ClaudeSetupBoxFailed" }>;
type RestoreChunks = Extract<SessionHostMessage, { type: "RestoreChunks" }>;
type CloneFailed = Extract<SessionHostMessage, { type: "TurnRepositoryCloneFailed" }>;
type TurnFailed = Extract<SessionHostMessage, { type: "TurnFailed" }>;
type TurnClaim = Extract<SessionHostMessage, { type: "TurnClaim" }>;
type TurnEvent = Extract<
  SessionHostMessage,
  { type: "TurnImageFetching" | "TurnRepositoryReady" | "TurnLines" | "TurnSteerDelivered" | "TurnComplete" }
>;
type RestoreDownloads = Extract<StoredControlMessage, { type: "RestoreDownloads" }>;
type StoredTurnOffer = Extract<StoredControlMessage, { type: "TurnOffer" }>;
type DispatchingOffer = { hostId: string; boxId: string; preparing: Promise<PreparedOffer | Unprepared> };
type Unprepared = { kind: "Failed"; reason: TurnFailureReason; detail: string; advancesStreak?: boolean };
type SnapshotNotStored = Extract<StoredControlMessage, { type: "SnapshotNotStored" }>;
type Handoff = { hostId: string; offer: StoredTurnOffer };
type TurnHandoff = Handoff & { type: "TurnHandoff" };
type StaleHosts = ReadonlyMap<string, number>;
const NONE_STALE: StaleHosts = new Map();
const hasEnded = ({ state }: { state: string }): boolean => state !== "Running" && state !== "Offered";
type ColdSessionState = "Stopped" | "Suspended" | "Archived";

type Placed = Pick<SessionRow, "host_id" | "box_id">;

const bootedImage = (image: BootImage): TurnImage =>
  image.kind === "Full"
    ? { kind: "Full", guestImageDigest: image.imageDigest }
    : {
        kind: "Layered",
        baseImageDigest: image.base.imageDigest,
        harnessLayerDigest: image.layer.layer.layerDigest,
      };

const isCold = (state: string): state is ColdSessionState =>
  state === "Stopped" || state === "Suspended" || state === "Archived";
export type Refused = { type: "Refused"; reason: string };
type OfferedTurn = { type: "Offered"; turn: TurnRow; session: SessionRow };
export type HostReply =
  | Refused
  | RestoreDownloads
  | Extract<StoredControlMessage, { type: "BoxDiscard" | "ClaudeSetupBoxDiscard" | "TurnClaimed" | "TurnWithdrawn" }>
  | StoredTurnOffer
  | TurnHandoff;

const refused = (reason: string): Refused => ({ type: "Refused", reason });
const unprocessed = (error: unknown): Unprocessed => ({ unprocessed: errorOf(error).message });

const startedByOf = ({
  principalId,
  details: { trigger, origin },
}: SessionRecord): Exclude<SessionStartedBy, { kind: "Prebuild" }> => {
  if (trigger !== undefined) return { kind: "Trigger", ...trigger };
  if (origin !== undefined) return { kind: "Turn", ...origin };
  return { kind: "Person", principalId };
};

type Listed = Pick<Session, "sessionId" | "name" | "createdAt" | "updatedAt"> & { read: () => Session };
type SessionView = { session: SessionRecord; lastTurn: TurnRow; usedMib: number | undefined; updatedAt: number };

const toSession = (
  tenantId: string,
  { session, lastTurn: last, usedMib, updatedAt }: SessionView,
  stale: StaleHosts,
): Session => {
  const { details, state } = session;
  const lastTurn = toTurn(tenantId, last, session, stale, usedMib);
  const heardAt = UNKNOWN_SESSION_STATES.includes(state) ? stale.get(session.hostId) : undefined;
  const shown = SessionSchema.parse({
    sessionId: session.sessionId,
    name: details.name,
    tenantId,
    principalId: session.principalId,
    startedBy: startedByOf(session),
    tags: details.tags.toSorted(),
    hostId: session.hostId,
    boxId: session.boxId,
    personaId: session.personaId,
    repository: session.repository,
    origin: details.issue === undefined ? { kind: "Prompt" } : { kind: "Issue", ...details.issue },
    spineItem: details.spineItem,
    harness: session.harness,
    harnessVersion: session.harnessVersion,
    model: namedModel(toSessionRow(session)) ?? undefined,
    boxRetention: details.boxRetention,
    boxMemoryMib: nextBoxMemoryMib(session),
    ...(heardAt === undefined ? { state } : { state: "Unknown", heardAt: iso(heardAt) }),
    lastTurnId: lastTurn.turnId,
    lastTurnState: lastTurn.state,
    lastTurnAt: iso(last.updated_at),
    lastTurn,
    lastTurnImage: last.details.image,
    prebuildLayer: prebuildLayerOf(details),
    createdAt: session.createdAt,
    updatedAt,
  });
  return { ...shown, lastTurn };
};

const prebuildLayerOf = ({
  prebuildAbsence,
  prebuildBoot,
  checkoutDigest,
}: SessionDetails): z.infer<typeof SessionPrebuildLayerSchema> | undefined => {
  if (prebuildAbsence !== undefined) {
    const { reason, detail } = prebuildAbsence;
    return SessionPrebuildLayerSchema.parse({ layer: "None", reason, detail });
  }
  if (prebuildBoot === undefined || checkoutDigest === undefined) return undefined;
  return checkoutLayer(prebuildBoot, checkoutDigest);
};

const unknownTurnDetail = (hostId: string, heardAt: number): string =>
  `host ${hostId} has not reported to the control plane since ${iso(heardAt)}, so the state of this turn is unknown until it reports again; check that its supervisor runs and reaches the control plane`;

const inFlightState = (state: string, hostId: string, stale: StaleHosts): Record<string, unknown> => {
  const heardAt = stale.get(hostId);
  return heardAt === undefined
    ? { state }
    : { state: "Unknown", heardAt: iso(heardAt), detail: unknownTurnDetail(hostId, heardAt) };
};

const shownSender = (sender: SentBy): TurnSender | undefined =>
  sender.kind === "Prebuild" || sender.kind === "ControlPlane" || sender.kind === "WakeNotice" ? undefined : sender;

const turnState = (row: TurnRow, stale: StaleHosts): Record<string, unknown> => {
  if (IN_FLIGHT.includes(row.state)) return inFlightState(row.state, row.host_id, stale);
  if (row.state === "Failed")
    return {
      state: row.state,
      reason: row.reason,
      detail: row.detail === null ? null : turnFailureDetail(row.detail),
      failedAt: row.failed_at,
    };
  if (row.state === "Completed" && row.warning !== null) return { state: row.state, warning: row.warning };
  return { state: row.state };
};

const turnSummary = ({ prompt: _prompt, goal: _goal, ...summary }: Turn): TurnSummary =>
  TurnSummarySchema.parse(summary);

const sentDetails = (sender: SentBy): Partial<TurnDetails> => {
  if (sender.kind === "Person" || sender.kind === "Turn") return { caller: sender };
  if (sender.kind === "Trigger") return { trigger: { triggerId: sender.triggerId, deliveryId: sender.deliveryId } };
  if (sender.kind === "Subscription")
    return { subscription: { subscriptionId: sender.subscriptionId, composed: false, lastEventId: 0 } };
  return {};
};

const senderOf = (
  { subscription, trigger, caller, previousTurnId }: TurnDetails,
  session: SessionRecord,
): TurnSender | undefined => {
  if (subscription !== undefined) return { kind: "Subscription", subscriptionId: subscription.subscriptionId };
  if (trigger !== undefined) return { kind: "Trigger", ...trigger };
  if (caller !== undefined || previousTurnId !== undefined) return caller;
  return startedByOf(session);
};

const toTurn = (
  tenantId: string,
  row: TurnRow,
  session: SessionRecord,
  stale: StaleHosts,
  usedMib: number | undefined,
): Turn => {
  const text = shownText(row.prompt, turnPromptKey(tenantId, row.turn_id));
  const turn = TurnSchema.parse({
    turnId: row.turn_id,
    tenantId,
    sessionId: row.session_id,
    boxId: row.box_id,
    sender: senderOf(row.details, session),
    ...text,
    ...(row.goal === null ? {} : { goal: row.goal }),
    ...turnState(row, stale),
    lineCount: row.line_count,
    image: row.details.image,
    cost:
      row.cost_basis === "NotReported" ? undefined : { costBasis: row.cost_basis, costMicroUsd: row.cost_micro_usd },
    boxMemory: row.reserved_mib === undefined ? undefined : { reservedMib: row.reserved_mib, usedMib },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
  return { ...turn, ...text };
};

type FleetHost = HostRecord & { antigravityGuest: boolean; prebuildGuest: boolean; unnamedModelGuest: boolean };

type DrainReads = { hosts: FleetHost[]; usages: ReportedHostUsage[]; held: HeldBox[] };

type AdmittedStart = {
  input: NewSession & { start: { model: string } };
  modelSource?: ModelSource;
  tags: string[];
  box: BoxSize;
  boxRetention: BoxRetention;
};

type Admitted = {
  kind: "Admitted";
  image: ImageAvailability;
  hosts: FleetHost[];
  usages: ReportedHostUsage[];
  placement: Placement;
  line: string | null;
  start: AdmittedStart;
};

type StartNotAdmitted = Exclude<SessionStarted<never>, { kind: "Started" }>;

type QueuedStart = AdmittedStart & { boxId: string; issue: IssueOfSession | null; name?: string };

type QueuedStartRow = { session_id: string; turn_id: string; input: string; created_at: number };

type QueuedStartView = QueuedStartRow & {
  failure_reason: string | null;
  failure_detail: string | null;
  failed_at: string | null;
};

type QueuedAttempt = { session: SessionRow; start: QueuedStart; take: () => boolean };

type QueuedSendRow = { turn_id: string; send: string; caller: string; created_at: number };

type LostSend = TurnSend & { failure?: { reason: TurnFailureReason; detail: string; failedAt: string } };

type QueuedRead = { session: Session; turns: Turn[] };

const lostSend = ({ send }: QueuedSendRow): LostSend => JSON.parse(send);

const startRow = (
  sessionId: string,
  start: AdmittedStart & Pick<QueuedStart, "name">,
  hostId: string,
  boxId: string,
  now: number,
): SessionRow => ({
  session_id: sessionId,
  name: start.name ?? null,
  principal_id: start.input.principalId,
  host_id: hostId,
  box_id: boxId,
  persona_id: start.input.start.personaId,
  repository: start.input.start.repository,
  harness: start.input.harness,
  harness_version: start.input.harnessVersion,
  model: start.input.start.model,
  model_source: start.modelSource ?? "Call",
  state: "Starting",
  last_line_seq: 0,
  endpoint: start.input.endpoint,
  box_memory_mib: start.box.boxMemoryMib,
  next_box_memory_mib: start.box.boxMemoryMib,
  box_disk_mib: start.box.boxDiskMib,
  box_retention: start.boxRetention,
  created_at: now,
  updated_at: now,
  details: {
    ...emptySessionDetails,
    endpoint: start.input.endpoint,
    modelSource: start.modelSource ?? "Call",
    boxRetention: start.boxRetention,
    tags: [...new Set(start.tags)].sort(),
    ...(start.input.startedBy.kind === "Turn"
      ? { origin: { sessionId: start.input.startedBy.sessionId, turnId: start.input.startedBy.turnId } }
      : {}),
    ...(start.input.startedBy.kind === "Trigger"
      ? { trigger: { triggerId: start.input.startedBy.triggerId, deliveryId: start.input.startedBy.deliveryId } }
      : {}),
    ...(start.input.start.spineItem === undefined ? {} : { spineItem: start.input.start.spineItem }),
    prebuildOptOut: start.input.start.noPrebuild === true,
  },
});

const LINE_ADMISSION = { memoryOversubscriptionPercent: 0 };

const LINED_START = {
  failureReason: "HostUpdating",
  failureDetail: "this session waits in the line of its host, and starts there once the control plane reads that line",
} as const;

export type Lined = LineTurn & { prompt: string; goal?: string | undefined; column?: Partial<PromptText> };
type WrittenPrompt = { text: PromptText & { lastEventId?: number }; column: Partial<PromptText> };

const noticed = (prompt: string, notice: string | null): string =>
  notice === null ? prompt : `${prompt}\n\n${notice}`;

const calledModelOf = (model: string): RunModel => ({ model, model_source: "Call" });

type AttemptTarget = { kind: "Warm" } | { kind: "Placed"; host: HostRecord; boxId: string };

type Drain = { reads: DrainReads | null; refused: Set<string>; evicts: boolean; failsWaiting: boolean };

const DISPATCH_ATTEMPTS = 2;
const OFFER_TRIES = 10;
const PROMPT_KEPT_MS = 60_000;

const newDrain = (): Drain => ({ reads: null, refused: new Set(), evicts: true, failsWaiting: true });

const offerPrompt = (harness: string, turn: Pick<TurnRow, "turn_id" | "prompt" | "goal">): string => {
  if (turn.goal === null) return turn.prompt;
  const goalFold = GOAL_FOLDS.get(harness);
  if (goalFold === undefined) throw new Error(`turn ${turn.turn_id} carries a goal, and ${harness} takes none`);
  return goalFold.fold(turn.prompt, turn.goal, GOAL_TURN_CAP);
};

const toSnapshot = (tenantId: string, sessionId: string, snapshot: StoredSnapshot | FailedSnapshot): Snapshot =>
  SnapshotSchema.parse({
    snapshotId: snapshot.snapshotId,
    tenantId,
    sessionId,
    boxId: snapshot.boxId,
    turnId: snapshot.turnId,
    snapshotSeq: snapshot.snapshotSeq,
    storageKey: snapshot.storageKey,
    outcome:
      "sizeBytes" in snapshot
        ? { state: "Stored", uploadedBytes: snapshot.sizeBytes }
        : { state: "Failed", reason: snapshot.reason, detail: snapshot.detail, failedAt: snapshot.failedAt },
    createdAt: snapshot.createdAt,
    updatedAt: "sizeBytes" in snapshot ? snapshot.updatedAt : snapshot.createdAt,
  });

const iso = (at: number): string => new Date(at).toISOString();

const boxSizeOf = (session: SessionRow): BoxSize => ({
  boxMemoryMib: session.box_memory_mib,
  boxDiskMib: session.box_disk_mib,
});

const nextBoxSizeOf = (session: SessionRow): BoxSize => ({
  boxMemoryMib: session.next_box_memory_mib,
  boxDiskMib: session.box_disk_mib,
});

const inNextBox = (session: SessionRow, hostId: string, boxId: string): SessionRow => ({
  ...session,
  host_id: hostId,
  box_id: boxId,
  box_memory_mib: session.next_box_memory_mib,
});

export const memberRows = (db: DurableDb<typeof tenantSchema>, secretSetId: string): MemberRow[] => {
  const { secretValues: values, secretCredentials: credentials, secretExpiries: expiries } = tenantSchema;
  return db
    .select({
      name: values.name,
      kind: values.kind,
      sealed: values.sealed,
      updated_at: values.updatedAt,
      revision: values.revision,
      provider: credentials.provider,
      expires_at: expiries.expiresAt,
    })
    .from(values)
    .leftJoin(credentials, and(eq(credentials.secretSetId, values.secretSetId), eq(credentials.name, values.name)))
    .leftJoin(expiries, and(eq(expiries.secretSetId, values.secretSetId), eq(expiries.name, values.name)))
    .where(eq(values.secretSetId, secretSetId))
    .orderBy(values.name)
    .all();
};

export const sealContext = (secretSetId: string, name: string): string => `${secretSetId}/${name}`;

export abstract class TenantSessions extends DurableObject<Env> {
  protected eventsAppended = false;
  private lifecycleAlarmDirty = false;
  private readonly runningTails = new Map<string, Promise<RunningTail>>();
  private readonly dispatchingOffers = new Map<string, DispatchingOffer>();
  private readonly offeringTurns = new Set<string>();
  protected readonly answering = new Set<string>();
  private readonly freed = new Set<string>();
  protected readonly work = new CollectedWork(() => this.ctx.storage);
  protected readonly revoking = new Map<string, Promise<void>>();
  protected readonly line = new HostLine(
    () => this.ctx.storage,
    (hostId) => this.host(hostId),
  );
  protected readonly records = new TenantRecords(
    () => this.ctx.storage,
    (sessionIds) => this.settleRest(sessionIds),
    (before, session) => {
      this.noteFreed(before, session);
      this.sessionStored(before, session);
    },
  );
  protected readonly clock = new ClockNotes(() => this.ctx.storage);
  protected readonly refusedTurns = new Map<string, Set<string>>();

  protected abstract settleRest(sessionIds: string[]): void;

  protected abstract sessionStored(before: SessionRecord | null, session: SessionRecord): void;

  protected abstract prepareClaudeSetup(
    tenantId: string,
    stored: StoredClaudeSetupOffer | StoredClaudeSetupCode,
    hostId: string,
    now: number,
  ): Promise<PreparedClaudeSetup>;

  protected abstract storedConnectorToken(connectorId: string, now: number): Promise<string | null>;

  protected abstract setupBuild(sessionId: string): SetupBuild | null;

  protected abstract layerKey(sessionId: string): string | undefined;

  protected abstract awaitsKeyRead(sessionId: string): boolean;

  protected abstract setupOwner(personaId: string): boolean;

  protected abstract prebuildBuilding(sessionId: string, now: number): void;

  protected abstract publishLayer(
    sessionId: string,
    stored: { storageKey: string; digest: string; sizeBytes: number },
    now: number,
  ): boolean;

  protected abstract recordBuildFailure(
    sessionId: string,
    phase: PrebuildFailurePhase,
    detail: string,
    fault: BuildFault,
    now: number,
  ): boolean;

  protected abstract prebuildStartRefusal(repository: string, noPrebuild: boolean): StartPrebuildRefused | null;

  protected abstract setPrebuildConfigurationFailing(
    prebuildConfigurationId: string,
    reason: FailingReason,
    detail: string,
    now: number,
  ): void;

  private readonly drainsTouched = new Set<string>();
  protected readonly deleting = new Map<string, Promise<SessionDeleted>>();

  protected async armAlarm(sendingTurnId?: string, pushRecoveryAt?: number): Promise<void> {
    const storage = this.ctx.storage;
    await armTenantAlarm(storage, this.sessionDueTimes(sendingTurnId), pushRecoveryAt);
  }

  protected sessionDueTimes(sendingTurnId?: string): number[] {
    const awaiting = this.awaitingSessions();
    return this.sessionsOfRing().flatMap((session) => {
      const { resend, rateLimitWakes } = session.details;
      const step = this.dueStep(session, awaiting);
      return [
        ...(resend === undefined || resend.turnId === sendingTurnId ? [] : [Date.parse(resend.resendAt)]),
        ...rateLimitWakes.map(({ dueAt, wakeAt }) => Date.parse(dueAt ?? wakeAt)),
        ...(step === null ? [] : [step.dueAt]),
      ];
    });
  }

  protected sessionsOfRing(only?: string): SessionRecord[] {
    const sessions = only === undefined ? this.records.openSessions() : this.records.sessions([only]);
    return sessions.filter(({ hostId }) => this.work.takesFrom(hostId) === (only !== undefined));
  }

  private sessionRow(sessionId: string): SessionRow | null {
    const session = this.records.session(sessionId);
    return session === null ? null : toSessionRow(session);
  }

  protected sessionOrStart(sessionId: string): SessionRow | null {
    return this.sessionRow(sessionId) ?? this.queuedStartRow("session_id", sessionId)?.session ?? null;
  }

  private turnOf(turn: TurnRecord): TurnRow {
    return toTurnRow(turn, this.offeringTurns.has(turn.turnId));
  }

  private rememberTail(turnId: string, tail: Promise<RunningTail>): Promise<RunningTail> {
    this.runningTails.set(turnId, tail);
    const forget = (): void => {
      if (this.runningTails.get(turnId) === tail) this.runningTails.delete(turnId);
    };
    tail.then(undefined, forget);
    return tail;
  }

  private async runningTail(
    tenantId: string,
    turn: TurnRow,
    readRow: (db: Env["DB"], turnId: string) => Promise<TurnTranscript | undefined> = transcriptOf,
  ): Promise<RunningTail> {
    const row = this.runningTails.has(turn.turn_id) ? undefined : await readRow(this.env.DB, turn.turn_id);
    if (row !== undefined) return tailOf(row);
    return this.runningTails.get(turn.turn_id) ?? this.rememberTail(turn.turn_id, this.listRunningTail(tenantId, turn));
  }

  private async closedTail(tenantId: string, turn: TurnRow): Promise<RunningTail> {
    const tail = await this.runningTail(tenantId, turn, (db, turnId) => closeTranscript(db, turnId, Date.now()));
    return tail.row === null ? tail : this.rememberTail(turn.turn_id, Promise.resolve(tail));
  }

  private async listRunningTail(tenantId: string, turn: TurnRow): Promise<RunningTail> {
    const session = this.sessionRow(turn.session_id);
    if (session === null) throw new Error(`turn ${turn.turn_id} runs in session ${turn.session_id}, which is gone`);
    let tail: RunningTail = {
      span: null,
      last: session.last_line_seq,
      outcome: { result: turn.details.result, cost: "None" },
      row: null,
    };
    const prefix = transcriptPrefix(tenantId, turn.session_id);
    for await (const chunk of chunksAfter(this.env.STORE, prefix, session.last_line_seq)) {
      tail =
        chunk.turnId === turn.turn_id
          ? withChunk(tail, { first: chunk.firstLineSeq, last: chunk.lastLineSeq }, chunk)
          : { ...tail, last: Math.max(tail.last, chunk.lastLineSeq) };
    }
    return tail;
  }

  private async lineCount(tenantId: string, turn: TurnRow): Promise<number> {
    if (turn.state !== "Running") return turn.line_count;
    return linesIn(await this.runningTail(tenantId, turn));
  }

  private async endedTranscript(tenantId: string, turn: TurnRow): Promise<EndedTranscript> {
    if (turn.state !== "Running") {
      const session = this.sessionRow(turn.session_id);
      if (session === null) throw new Error(`turn ${turn.turn_id} ends in session ${turn.session_id}, which is gone`);
      return { lineCount: turn.line_count, lastLineSeq: session.last_line_seq, cost: "None" };
    }
    const tail = await this.closedTail(tenantId, turn);
    return { lineCount: linesIn(tail), lastLineSeq: tail.last, cost: tail.outcome.cost };
  }

  private recordCost(turnId: string, cost: ReportedCost): void {
    if (typeof cost === "string") return;
    const { sessionId, hostId, details } = this.records.presentTurn(turnId);
    const handed = details.handovers.findLast((handover) => handover.hostId === hostId)?.variableNames ?? [];
    const costBasis = costBasisOf(this.records.presentSession(sessionId).harness, handed);
    if (costBasis === undefined || costBasis === "NotReported") return;
    this.records.updateTurn(turnId, { costBasis, costMicroUsd: cost });
  }

  private presentSession(tenantId: string, sessionId: string): Session {
    const session = this.getSession(tenantId, sessionId);
    if (session === null) throw new Error(`session ${sessionId} vanished while it was read back`);
    return session;
  }

  private turnRow(turnId: string): TurnRow | null {
    const turn = this.records.turn(turnId);
    return turn === null ? null : this.turnOf(turn);
  }

  private inFlightTurns(sessionId: string): TurnRow[] {
    const session = this.records.session(sessionId);
    return session === null ? [] : this.inFlightOf(session);
  }

  private inFlightOf(session: SessionRecord): TurnRow[] {
    return this.records
      .openTurns(session)
      .filter(inFlight)
      .map((turn) => this.turnOf(turn));
  }

  private latestTurn(sessionId: string): TurnRow | null {
    const [head] = this.inFlightTurns(sessionId);
    const latest = this.records.newestTurn(
      this.records.presentSession(sessionId),
      (turn) => isHead(turn) && (!inFlight(turn) || turn.turnId === head?.turn_id),
    );
    return latest === null ? null : this.turnOf(latest);
  }

  private lastRanTurn(sessionId: string): TurnRecord | null {
    return this.records.newestTurn(
      this.records.presentSession(sessionId),
      (turn) => isHead(turn) && this.turnOf(turn).offer_sent === 1,
    );
  }

  private setSessionState(sessionId: string, state: SessionState, now: number): void {
    this.records.transaction(() => {
      this.records.updateSession(sessionId, { state, updatedAt: now });
      this.sessionEntered(sessionId, state, now);
    });
  }

  protected appendEvent(event: NewTenantEvent, now: number): number {
    return this.recordEvent(event, now);
  }

  protected recordEvent(event: NewTenantEvent, now: number): number {
    this.eventsAppended = true;
    const sessionId = "sessionId" in event ? event.sessionId : undefined;
    return this.records.appendEvent({
      createdAt: now,
      payload: storedPayload(event),
      ...(sessionId === undefined ? {} : { tags: this.eventTags(sessionId) }),
      ...(sessionId === undefined || event.event === "TriggerStartRefused" ? {} : { sessionId }),
    });
  }

  protected eventTags(sessionId: string): string[] {
    return (
      this.records.session(sessionId)?.details.tags ?? this.queuedStartRow("session_id", sessionId)?.start.tags ?? []
    );
  }

  protected withFolded(turn: TurnRecord): TurnRecord[] {
    return [turn, ...this.records.turns(turn.details.foldedTurnIds)];
  }

  protected textOf({ turnId, prompt, details: { goal } }: TurnRecord): Promise<PromptText> {
    return promptText(this.env.STORE, turnPromptKey(this.tenantName(), turnId), { prompt, goal });
  }

  protected async textsOf(sessionId: string): Promise<Map<string, PromptText>> {
    const session = this.records.session(sessionId);
    const turns = session === null ? [] : this.records.openTurns(session).flatMap((turn) => this.withFolded(turn));
    const inFiles = turns.filter(({ prompt }) => prompt === "");
    return new Map(await Promise.all(inFiles.map(async (turn) => [turn.turnId, await this.textOf(turn)] as const)));
  }

  protected offeredPrompt(harness: string, turn: TurnRow, _texts: Texts): OfferedPrompt {
    return { kind: "Composed", prompt: offerPrompt(harness, turn) };
  }

  protected fragmentPrompt(turn: TurnRow, _texts: Texts): FragmentPrompt {
    return { kind: "Composed", prompt: turn.prompt };
  }

  protected lineFragment({ turnId, prompt }: Lined, texts: Texts): FragmentPrompt & { source: string } {
    return { kind: "Composed", prompt: texts.get(turnId)?.prompt ?? prompt, source: "a send" };
  }

  protected promptSource(_turnId: string): string {
    return "a send";
  }

  private foldedPrompt(harness: string, head: TurnRow, texts: Texts, next: () => FoldCandidate | null): OfferedPrompt {
    const own = this.offeredPrompt(harness, { ...head, goal: null }, texts);
    if (own.kind === "Uncomposable") return own;
    const { turn_id: turnId, goal } = head;
    const first = { turnId, source: this.promptSource(turnId), prompt: own.prompt, goal };
    return { kind: "Composed", prompt: this.foldedOffer(harness, first, next) };
  }

  private foldedOffer(harness: string, head: PromptFragment, next: () => FoldCandidate | null): string {
    const { turnId, goal } = head;
    const limit =
      (goal === null ? undefined : GOAL_FOLDS.get(harness)?.limit) ?? TurnOfferSchema.shape.prompt.maxLength;
    if (limit === null) throw new Error("the turn offer schema sets no prompt limit");
    const finish = (prompt: string) => offerPrompt(harness, { turn_id: turnId, prompt, goal });
    return foldPrompts({ ...head, goal: null }, next, finish, limit);
  }

  private fold(harness: string, turn: TurnRow, waiting: boolean, texts: Texts, lined: Lined[] = []): OfferedPrompt {
    const now = Date.now();
    const head = withText(turn, texts);
    const detail = `This prompt was folded into turn ${head.turn_id}, which runs it with the prompts queued beside it. Read turn ${head.turn_id} for the outcome.`;
    const recorded = this.records
      .turns(head.details.foldedTurnIds)
      .map((folded) => withText(this.turnOf(folded), texts));
    const behind = this.inFlightTurns(head.session_id)
      .filter(({ offer_sent }) => offer_sent === 0)
      .map((each) => withText(each, texts));
    const join = (turnId: string, commit?: () => void): void => {
      commit?.();
      const { foldedTurnIds } = this.records.presentTurn(head.turn_id).details;
      this.records.updateTurn(head.turn_id, { details: { foldedTurnIds: [...foldedTurnIds, turnId] } });
      this.records.updateTurn(turnId, { details: { foldedInto: head.turn_id } });
      this.writeTurnFailure(turnId, "Cancelled", detail, iso(now), 0, now);
    };
    let at = 0;
    let kept = 0;
    const prompt = this.foldedPrompt(harness, head, texts, () => {
      const folded = recorded[at];
      at += 1;
      if (folded !== undefined) {
        return {
          fragment: {
            turnId: folded.turn_id,
            source: this.promptSource(folded.turn_id),
            prompt: folded.prompt,
            goal: folded.goal,
          },
          accept: () => {
            kept += 1;
          },
        };
      }
      if (!waiting) return null;

      const place = at - 1 - recorded.length;
      const turn = behind[place];
      if (turn === undefined) {
        const { model, details } = this.records.presentSession(head.session_id);
        const own = { model, model_source: details.modelSource };
        return this.lineCandidate(head, own, lined[place - behind.length], texts, (taken, commit) => {
          this.leaveLine(taken, head.host_id, head.box_id);
          join(taken.turnId, commit);
        });
      }
      if (!runsAlike(turn, head)) return null;
      const fragment = this.fragmentPrompt(turn, texts);
      if (fragment.kind === "Uncomposable") return null;
      return {
        fragment: {
          turnId: turn.turn_id,
          source: this.promptSource(turn.turn_id),
          prompt: fragment.prompt,
          goal: turn.goal,
        },
        accept: () => join(turn.turn_id, fragment.commit),
      };
    });
    if (prompt.kind === "Composed" && kept < recorded.length)
      throw new Error(`turn ${head.turn_id} no longer fits the prompts folded into it`);
    return prompt;
  }

  private lineCandidate(
    head: RunModel,
    own: RunModel,
    lined: Lined | undefined,
    texts: Texts,
    take: (lined: Lined, commit?: () => void) => void,
  ): FoldCandidate | null {
    if (lined === undefined) return null;
    const runs = lined.model === "" ? own : calledModelOf(lined.model);
    const fragment = this.lineFragment(lined, texts);
    if (!runsAlike(runs, head) || fragment.kind === "Uncomposable") return null;
    const { turnId, goal = null } = lined;
    return {
      fragment: { turnId, source: fragment.source, prompt: fragment.prompt, goal },
      accept: () => take(lined, fragment.commit),
    };
  }

  private leaveLine(lined: Lined, hostId: string, boxId: string): TurnRow {
    const { turnId, sessionId, sender, createdAt, model } = lined;
    const { prompt, goal } = { ...lined, ...lined.column };
    this.line.take([turnId]);
    const send = { prompt, ...(goal === undefined ? {} : { goal }), ...(model === "" ? {} : { model }) };
    return this.newTurn(this.records.presentSession(sessionId), hostId, boxId, send, createdAt, sender, turnId);
  }

  protected takeLifecycleAlarmDirty(): boolean {
    const dirty = this.lifecycleAlarmDirty;
    this.lifecycleAlarmDirty = false;
    return dirty;
  }

  protected personaLifecycle(personaId: string): LifecycleTimeouts {
    return personaTimeouts(durableDb(this.ctx.storage, tenantSchema), personaId);
  }

  protected resolvedLifecycle(personaId: string | null): ResolvedLifecycle {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const { sessionLifecycleDefaults } = settingsOf(this.env);
    const tenant = tenantTimeouts(db);
    return personaId === null
      ? resolveLifecycle(sessionLifecycleDefaults, tenant)
      : resolveLifecycle(sessionLifecycleDefaults, tenant, personaTimeouts(db, personaId));
  }

  private restartStep(sessionId: string, now: number): void {
    const session = this.records.presentSession(sessionId);
    const { state, personaId, details } = session;
    const next = NEXT_STEP[state];
    const due =
      next === undefined || this.inFlightOf(session).length > 0 || this.line.of(sessionId).length > 0
        ? undefined
        : { step: next.step, dueAt: now + this.resolvedLifecycle(personaId)[next.timeout] * 1000 };
    this.records.updateSession(sessionId, {
      details: { due, suspendingBoxId: state === "Stopping" ? details.suspendingBoxId : undefined },
    });
    this.lifecycleAlarmDirty ||= due !== undefined;
  }

  private dueStep(session: SessionRecord, awaiting: ReadonlySet<string>): NonNullable<SessionDetails["due"]> | null {
    const { state, sessionId, details } = session;
    const { due } = details;
    if (due === undefined) return null;
    const turnInFlight = this.inFlightOf(session).length > 0 || this.line.of(sessionId).length > 0;
    return stepDue(due.step, { state, turnInFlight, awaitsTurn: awaiting.has(sessionId) }) ? due : null;
  }

  protected abstract awaitingSessions(): Set<string>;

  protected restartStoppedTimer(sessionId: string, now: number): void {
    if (this.sessionRow(sessionId)?.state === "Stopped" && !this.awaitingSessions().has(sessionId))
      this.restartStep(sessionId, now);
  }

  private suspending(session: Pick<SessionRow, "session_id" | "box_id">): boolean {
    return this.records.session(session.session_id)?.details.suspendingBoxId === session.box_id;
  }

  private markSuspend(session: Pick<SessionRow, "session_id" | "box_id">): void {
    this.records.updateSession(session.session_id, { details: { suspendingBoxId: session.box_id } });
  }

  private sessionEntered(sessionId: string, state: SessionState, now: number, turnId?: string): void {
    this.restartStep(sessionId, now);
    this.touchDrain(sessionId);
    if (state === "Idle") {
      const settled = turnId ?? this.latestTurn(sessionId)?.turn_id;
      if (settled === undefined)
        throw new Error(`session ${sessionId} went Idle with no turn, though a start always offers one`);
      this.appendEvent({ event: "SessionIdle", sessionId, turnId: settled }, now);
    } else if (state === "Suspended") this.appendEvent({ event: "SessionSuspended", sessionId }, now);
    else if (state === "Stopped") this.appendEvent({ event: "SessionStopped", sessionId }, now);
    else if (state === "Failed") this.appendEvent({ event: "SessionFailed", sessionId }, now);
    else if (state === "Archived") this.appendEvent({ event: "SessionArchived", sessionId }, now);
    else return;
    const code = sessionFreesRoom(state, state === "Idle" ? this.heldBoxes(sessionId)[0] : undefined);
    if (code === null) return;
    const session = this.sessionRow(sessionId);
    if (session === null) throw new Error(`session ${sessionId} vanished before its capacity signal`);
    this.releaseRoom(session.host_id, code);
  }

  protected personaRow(personaId: string): PersonaRow | null {
    const { personas } = tenantSchema;
    const row = durableDb(this.ctx.storage, tenantSchema)
      .select({
        name: personas.name,
        boxMemoryMib: personas.boxMemoryMib,
        boxDiskMib: personas.boxDiskMib,
        boxRetention: query<BoxRetention>`${personas.boxRetention}`,
        tumpelMcp: personas.tumpelMcp,
      })
      .from(personas)
      .where(eq(personas.personaId, personaId))
      .get();
    return row === undefined ? null : { ...row, tumpelMcp: row.tumpelMcp === 1 };
  }

  protected sessionPersona(sessionId: string): SessionPersona | null {
    const session = this.sessionOrStart(sessionId);
    const persona = session === null ? null : this.personaRow(session.persona_id);
    if (session === null || persona === null) return null;
    return { personaId: session.persona_id, name: persona.name, tumpelMcp: persona.tumpelMcp };
  }

  protected tumpelMcp(sessionId: string): boolean {
    return this.sessionPersona(sessionId)?.tumpelMcp ?? false;
  }

  protected async serveTurnToken(turnId: string): Promise<ConnectorTokenServed> {
    const turn = this.turnRow(turnId);
    const session = turn === null ? null : this.sessionRow(turn.session_id);
    if (turn === null || session === null || !this.tumpelMcp(session.session_id)) return { kind: "Refused" };
    if (turn.state !== "Running") return { kind: "NotRunning" };
    const tenantId = this.ctx.id.name;
    if (tenantId === undefined) throw new Error(`the tenant Durable Object serving turn ${turnId} has no name`);
    const expiresAt = this.budgetStart(turn) + settingsOf(this.env).turnTotalBudgetSeconds * 1000;
    const key = await keyStoreOf(this.env).signingKey(TURN_TOKEN_SIGNING_PURPOSE);
    const accessToken = await mintTurnToken(key, {
      tenantId,
      principalId: session.principal_id,
      sessionId: session.session_id,
      turnId,
      expiresAt,
    });
    return { kind: "Served", token: { accessToken, expiresAt: iso(expiresAt) } };
  }

  private boxSize(personaId: string): PersonaRow {
    const persona = this.personaRow(personaId);
    if (persona !== null) return persona;
    if (this.setupOwner(personaId))
      return { name: SETUP_PERSONA_NAME, ...SIZED_SETUP_BOX, boxRetention: "Warm", tumpelMcp: false };
    throw new Error(`persona ${personaId} is gone, so its box size is unknown`);
  }

  protected personaSecretSets(personaId: string): SecretSetBinding[] {
    const { personaSecretSets, secretSets } = tenantSchema;
    return durableDb(this.ctx.storage, tenantSchema)
      .select({ secretSetId: secretSets.secretSetId, name: secretSets.name })
      .from(personaSecretSets)
      .innerJoin(secretSets, eq(secretSets.secretSetId, personaSecretSets.secretSetId))
      .where(eq(personaSecretSets.personaId, personaId))
      .orderBy(secretSets.name)
      .all();
  }

  protected secretUnion(sets: readonly SecretSetBinding[]): SecretUnion {
    const db = durableDb(this.ctx.storage, tenantSchema);
    return resolveSecretUnion(sets, ({ secretSetId }) => memberRows(db, secretSetId));
  }

  private cloneFailureDetail(session: SessionRow, hostDetail: string): string {
    const sets = this.personaSecretSets(session.persona_id);
    const [set] = sets;
    const token =
      set !== undefined && sets.length === 1
        ? `GITHUB_TOKEN of secret set ${set.name}`
        : `GITHUB_TOKEN in the persona's secret sets (${sets.map(({ name }) => name).join(", ")})`;
    return `${hostDetail}. Check that ${session.repository} exists and that the GitHub App installation or the ${token} can read it, then send the turn again`;
  }

  private refusedSetDetail(session: SessionRow, turnId: string, hostId: string, hostDetail: string): string {
    const held = this.handoverHolder(turnId, hostId);
    const { secretSets } = tenantSchema;
    const set =
      held &&
      durableDb(this.ctx.storage, tenantSchema)
        .select({ name: secretSets.name })
        .from(secretSets)
        .where(eq(secretSets.secretSetId, held.secretSetId))
        .get();
    if (set !== undefined) {
      return `${hostDetail}. The credential comes from secret set ${set.name}; replace its value, then send the turn again`;
    }
    const names = this.personaSecretSets(session.persona_id)
      .map(({ name }) => name)
      .join(", ");
    return `${hostDetail}. Check the credential in the persona's secret sets (${names}), then send the turn again`;
  }

  protected secretUnionKeys(sets: readonly SecretSetBinding[]): Exclude<SecretSetKeysRead, { kind: "NotFound" }> {
    const union = this.secretUnion(sets);
    if (union.kind !== "Resolved") return union;
    const members = [];
    for (const { row, set } of union.members) {
      const stored = storedKeys([row]);
      if (stored.kind === "Unreadable")
        return { ...set, kind: "Unreadable", member: stored.name, detail: stored.detail };
      members.push(...stored.keys);
    }
    return {
      kind: "Resolved",
      members,
      names: sets.map(({ name }) => name),
    };
  }

  private wrappedDataKey(): string | null {
    const { dataKeys } = tenantSchema;
    return (
      durableDb(this.ctx.storage, tenantSchema).select({ wrapped: dataKeys.wrapped }).from(dataKeys).get()?.wrapped ??
      null
    );
  }

  protected async holdDataKey(): Promise<void> {
    if (this.wrappedDataKey() !== null) return;
    const wrapped = await keyStoreOf(this.env).wrap(await generateDataKey());
    durableDb(this.ctx.storage, tenantSchema)
      .insert(tenantSchema.dataKeys)
      .values({ dataKeyId: 1, wrapped, createdAt: Date.now() })
      .run();
  }

  protected dataKey(): Promise<CryptoKey> {
    const wrapped = this.wrappedDataKey();
    if (wrapped === null)
      throw new Error("the tenant holds no data key; the Durable Object constructor creates it before any request");
    return keyStoreOf(this.env).unwrap(wrapped);
  }

  protected writtenRevision(secretSetId: string, name: string | null, now: number): number | undefined {
    const { secretSets } = tenantSchema;
    return durableDb(this.ctx.storage, tenantSchema)
      .update(secretSets)
      .set({
        name: query`coalesce(${name}, ${secretSets.name})`,
        updatedAt: now,
        revision: query`${secretSets.revision} + 1`,
      })
      .where(eq(secretSets.secretSetId, secretSetId))
      .returning({ revision: secretSets.revision })
      .get()?.revision;
  }

  protected nextRevision(secretSetId: string, now: number): number {
    const { secretSets } = tenantSchema;
    const set = durableDb(this.ctx.storage, tenantSchema)
      .update(secretSets)
      .set({ updatedAt: now, revision: query`${secretSets.revision} + 1` })
      .where(eq(secretSets.secretSetId, secretSetId))
      .returning({ revision: secretSets.revision })
      .get();
    if (set === undefined) throw new Error(`secret set ${secretSetId} vanished during a write to its members`);
    return set.revision;
  }

  protected replaceCredentialMember(
    secretSetId: string,
    member: { kind: "SubscriptionToken" | "CredentialFile"; name: string; provider: string },
    sealed: string,
    expiresAt: string,
    now: number,
  ): void {
    const { secretExpiries, secretCredentials, secretValues } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const revision = this.nextRevision(secretSetId, now);
    const { name, kind, provider } = member;
    for (const table of [secretExpiries, secretCredentials, secretValues]) {
      db.delete(table)
        .where(and(eq(table.secretSetId, secretSetId), eq(table.name, name)))
        .run();
    }
    db.insert(secretValues).values({ secretSetId, name, kind, sealed, updatedAt: now, revision }).run();
    db.insert(secretCredentials).values({ secretSetId, name, provider }).run();
    db.insert(secretExpiries).values({ secretSetId, name, expiresAt }).run();
  }

  private handoverHolder(turnId: string, hostId: string): CredentialHolder | undefined {
    return this.records.turn(turnId)?.details.handovers.findLast((handover) => handover.hostId === hostId)?.holder;
  }

  private async storeCredentialFile(
    session: SessionRow,
    turnId: string,
    hostId: string,
    credentialFile: string,
  ): Promise<void> {
    const held = this.handoverHolder(turnId, hostId);
    if (held === undefined) return;
    const { secretValues: values, secretExpiries: expiries, personaSecretSets: bindings, secretSets } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const { secretSetId, memberName, memberRevision } = held;
    const sealed = await seal(await this.dataKey(), credentialFile, sealContext(secretSetId, memberName));
    const expiresAt = accessTokenExpiry(credentialFile);
    this.records.transaction(() => {
      const now = Date.now();
      const currentBinding = db
        .select({ secretSetId: bindings.secretSetId })
        .from(bindings)
        .where(and(eq(bindings.personaId, session.persona_id), eq(bindings.secretSetId, secretSetId)));
      const written = db
        .update(values)
        .set({
          sealed,
          updatedAt: now,
          revision: query`(SELECT ${secretSets.revision} + 1 FROM ${secretSets} WHERE ${secretSets.secretSetId} = ${secretSetId})`,
        })
        .where(
          and(
            eq(values.secretSetId, secretSetId),
            eq(values.name, memberName),
            eq(values.kind, "CredentialFile"),
            eq(values.revision, memberRevision),
            inArray(values.secretSetId, currentBinding),
          ),
        )
        .returning({ name: values.name })
        .get();
      if (written === undefined) return;
      if (expiresAt !== null) {
        db.update(expiries)
          .set({ expiresAt })
          .where(and(eq(expiries.secretSetId, secretSetId), eq(expiries.name, memberName)))
          .run();
      }
      db.update(secretSets)
        .set({ updatedAt: now, revision: query`${secretSets.revision} + 1` })
        .where(eq(secretSets.secretSetId, secretSetId))
        .run();
    });
  }

  protected async unsealMembers(rows: readonly HeldMember[]): Promise<SecretMember[]> {
    if (rows.length === 0) return [];
    const dataKey = await this.dataKey();
    const members: SecretMember[] = [];
    for (const { row, set } of rows) {
      const value = await unseal(dataKey, row.sealed, sealContext(set.secretSetId, row.name));
      members.push(toMember(row, value));
    }
    return members;
  }

  protected async repositoryToken(
    tenantId: string,
    repository: GitHubRepository,
    now: number,
    scope: TokenScope,
  ): Promise<Minted> {
    const installation = await installationOn(this.env.DB, tenantId, repository.owner);
    if (installation === null) {
      const accounts = (await installationsOf(this.env.DB, tenantId)).map(({ accountLogin }) => accountLogin);
      return uncovered(accounts, repository);
    }
    const app = await appKey(this.env.DB, keyStoreOf(this.env));
    if (app === null) {
      throw new Error(
        `tenant ${tenantId} holds GitHub installation ${installation.installationId}, and the stage holds no GitHub App; create it again and connect GitHub`,
      );
    }
    return mintInstallationToken(
      (url, init) => fetch(url, init),
      this.env.GITHUB_API_ORIGIN,
      app,
      installation,
      repository,
      now,
      scope,
    );
  }

  protected async repositoryReadToken(
    tenantId: string,
    personaId: string,
    repository: GitHubRepository,
    now: number,
    permissions: Permissions,
  ): Promise<ReadToken> {
    const persona = this.personaRow(personaId);
    if (persona === null) throw new Error(`persona ${personaId} is gone; the start checked it a moment ago`);
    const minted = await this.repositoryToken(tenantId, repository, now, { kind: "Exact", permissions });
    if (minted.kind === "Minted") return { kind: "Token", token: minted.token };
    if (minted.kind === "Refused") return minted;
    const sets = this.personaSecretSets(personaId);
    const union = this.secretUnion(sets);
    if (union.kind !== "Resolved") return { kind: "Refused", detail: union.detail };
    const members = union.members.filter(({ row }) => row.kind === "Variable" && row.name === REPOSITORY_TOKEN);
    const variables = (await this.unsealMembers(members)).map(({ name, value }) => ({ name, value }));
    const credential = repositoryCredential(variables, minted);
    if (credential.kind === "Refused") return credential;
    const token = credential.variables.find((variable) => variable.name === REPOSITORY_TOKEN)?.value;
    if (token === undefined) {
      return {
        kind: "Refused",
        detail: `no token reads ${repository.owner}/${repository.name}: the tenant has no GitHub App installation for it and the persona's secret set holds no ${REPOSITORY_TOKEN}; connect GitHub for ${repository.owner}, or add a ${REPOSITORY_TOKEN} that reads the repository to the persona's secret set`,
      };
    }
    return { kind: "Token", token };
  }

  private async ownerTokens(
    tenantId: string,
    installations: Installation[],
    target: GitHubRepository,
    now: number,
  ): Promise<GitHubAnswer<OwnerToken[]>> {
    const app = await appKey(this.env.DB, keyStoreOf(this.env));
    if (app === null) {
      throw new Error(
        `tenant ${tenantId} holds GitHub installations, and the stage holds no GitHub App; create it again and connect GitHub`,
      );
    }
    return mintOwnerTokens(
      (url, init) => fetch(url, init),
      this.env.GITHUB_API_ORIGIN,
      app,
      installations,
      target,
      now,
    );
  }

  private async botIdentity(token: string): Promise<IdentityAnswer> {
    const app = await storedApp(this.env.DB);
    if (app === null) {
      return {
        kind: "Refused",
        nonTransient: true,
        detail:
          "the stage's GitHub App was removed after it minted the repository token; create it again, connect GitHub, then send the turn again",
      };
    }
    const login = botLogin(app.slug);
    if (app.botUserId !== null) {
      return { kind: "Identity", identity: commitIdentity({ githubUserId: app.botUserId, login }) };
    }
    const read = await botUserId((url, init) => fetch(url, init), this.env.GITHUB_API_ORIGIN, app.slug, token);
    if (!read.ok) {
      return {
        kind: "Refused",
        nonTransient: false,
        detail: `${read.detail}; the box commits as ${login}, whose GitHub user id the control plane reads once from GitHub, so send the turn again`,
      };
    }
    await storeBotUserId(this.env.DB, read.value);
    return { kind: "Identity", identity: commitIdentity({ githubUserId: read.value, login }) };
  }

  private async commitIdentityOf(
    minted: Minted,
    source: RepositoryCredentialSource,
    holder: SecretSetBinding | undefined,
    secretSetNames: string,
  ): Promise<IdentityAnswer> {
    if (minted.kind === "Minted") return this.botIdentity(minted.token);
    if (source === "None" || holder === undefined) {
      return {
        kind: "Refused",
        nonTransient: true,
        detail: `the turn has no GitHub credential to clone, commit and push with: no GitHub App installation of the tenant covers its repository and the persona's secret set list (${secretSetNames}) holds no ${REPOSITORY_TOKEN}; connect GitHub, or add a Variable member ${REPOSITORY_TOKEN} to the secret set, then send the turn again`,
      };
    }
    const { secretSetGithubUsers } = tenantSchema;
    const user = durableDb(this.ctx.storage, tenantSchema)
      .select({ githubUserId: secretSetGithubUsers.githubUserId, login: secretSetGithubUsers.login })
      .from(secretSetGithubUsers)
      .where(eq(secretSetGithubUsers.secretSetId, holder.secretSetId))
      .get();
    if (user === undefined) {
      return {
        kind: "Refused",
        nonTransient: true,
        detail: `secret set ${holder.name} holds a ${REPOSITORY_TOKEN} written before the control plane read its GitHub user; write it again, then send the turn again`,
      };
    }
    return { kind: "Identity", identity: commitIdentity(user) };
  }

  protected host(hostId: string): HostLink {
    if (!this.signsRequests(hostId)) return this.channel(hostId);
    return new SignedHost(hostId, {
      line: this.line,
      orders: this.env.HOST_ORDERS.getByName(hostId),
      online: () => this.hostPresent(hostId),
      offered: (turnId) => {
        if (this.records.turn(turnId)?.phase === "Waiting") this.markOffered(turnId);
      },
      prepareClaudeSetup: (stored) => this.prepareClaudeSetup(this.tenantName(), stored, hostId, Date.now()),
      waitUntil: (given) => this.ctx.waitUntil(given),
    });
  }

  private channel(hostId: string) {
    return this.env.HOST.getByName(hostId);
  }

  protected signsRequests(hostId: string): boolean {
    return (this.hostHeadroom(hostId)?.channel_protocol ?? 0) >= SIGNED_CHANNEL_PROTOCOL;
  }

  protected tenantName(): string {
    const tenantId = this.ctx.id.name;
    if (tenantId === undefined) throw new Error("the tenant Durable Object has no name");
    return tenantId;
  }

  private async offer(tenantId: string, session: SessionRow, turn: TurnRow, from: Placed = session): Promise<void> {
    await this.host(session.host_id).raiseWake();
    const runs = await this.offerModel(tenantId, turn.turn_id, session, turn);
    if (runs === null) return;
    const texts = await this.textsOf(turn.session_id);
    const offered = this.records.transaction(() => {
      const current = this.turnRow(turn.turn_id);
      if (current?.state !== "Offered" || current.offer_sent === 1) return null;
      this.offeringTurns.add(turn.turn_id);
      this.storeRun(current, runs);
      const ran = this.presentTurnRow(turn.turn_id);
      return { turn: ran, prompt: this.fold(session.harness, ran, true, texts) };
    });
    if (offered === null) return;
    const requeued = await this.sendOffered(tenantId, session, offered.turn, offered.prompt, from).finally(() => {
      this.offeringTurns.delete(turn.turn_id);
    });
    if (requeued && offered.turn.model_source === "Harness") await this.runQueued(tenantId, turn.turn_id);
  }

  private async sendOffered(
    tenantId: string,
    session: SessionRow,
    turn: TurnRow,
    prompt: OfferedPrompt,
    from: Placed,
  ): Promise<boolean> {
    const sent = await this.deliver(tenantId, session, turn, prompt);
    if (sent === "Refused" || sent === "Offline" || sent === "Unsent") {
      const previous: "Idle" | ColdSessionState = this.boxUnborn(turn)
        ? isCold(session.state)
          ? session.state
          : "Stopped"
        : "Idle";
      const requeued = this.requeue(turn.turn_id, session, previous, from);
      await this.wakeHosts(tenantId);
      return requeued;
    }
    const offering = this.offeringTurns.has(turn.turn_id) && this.records.turn(turn.turn_id)?.phase === "Waiting";
    if (sent === "Sent" && offering) this.markOffered(turn.turn_id);
    if (sent !== null) await this.offerSettled(tenantId, turn.turn_id, session, sent);
    return false;
  }

  private markOffered(turnId: string): TurnRow {
    return this.turnOf(this.records.updateTurn(turnId, { phase: "Offered", unheldHeartbeats: 0 }));
  }

  private presentTurnRow(turnId: string): TurnRow {
    return this.turnOf(this.records.presentTurn(turnId));
  }

  protected async followedModel(tenantId: string, personaId: string, harness: string): Promise<RunModel> {
    const settings = MODEL_SETTINGS.get(harness);
    if (settings === undefined) return HARNESS_DEFAULT;
    const { personaFiles } = tenantSchema;
    const file = durableDb(this.ctx.storage, tenantSchema)
      .select({ digest: personaFiles.digest })
      .from(personaFiles)
      .where(and(eq(personaFiles.personaId, personaId), eq(personaFiles.path, settings.path)))
      .get();
    if (file === undefined) return HARNESS_DEFAULT;
    const model = modelIn(settings, await this.settingsText(tenantId, settings.path, file.digest));
    return model === null ? HARNESS_DEFAULT : { model, model_source: "Persona" };
  }

  private async settingsText(tenantId: string, path: string, digest: string): Promise<string> {
    const text = await this.env.STORE.get(personaFileKey(tenantId, digest))
      .then((held) => held?.text())
      .catch((error: unknown) => {
        throw new SettingsUnreadError(errorOf(error).message, { cause: error });
      });
    if (text === undefined)
      throw new SettingsUnreadError(`the store holds no bytes for ${path} under digest ${digest}`);
    return text;
  }

  protected calledModel(sessionId: string): string | undefined {
    const runs = this.sessionRow(sessionId) ?? this.queuedModel(sessionId);
    return runs?.model_source === "Call" ? runs.model : undefined;
  }

  private queuedModel(sessionId: string): RunModel | null {
    const queued = this.queuedStartRow("session_id", sessionId);
    if (queued === null) return null;
    const sent = this.queuedSends(sessionId).map(({ send }): TurnSend => JSON.parse(send));
    const named = [...sent, ...this.line.of(sessionId)].flatMap(({ model = "" }) => (model === "" ? [] : [model]));
    const model = named.at(-1);
    return model === undefined ? queued.session : { model, model_source: "Call" };
  }

  private async offerModel(
    tenantId: string,
    turnId: string,
    session: SessionRow,
    { model, model_source }: RunModel,
    { failsWaiting }: Drain = newDrain(),
  ): Promise<RunModel | null> {
    if (model_source === "Call") return { model, model_source };
    return this.followedModel(tenantId, session.persona_id, session.harness).catch(async (error: unknown) => {
      if (errorOf(error).cause !== undefined && this.countFailedTry(turnId, errorOf(error)) < OFFER_TRIES) {
        await this.wakeHosts(tenantId);
        return null;
      }
      if (!failsWaiting) return null;
      const detail = `the control plane could not read the persona's harness settings file: ${errorOf(error).message}; send the turn again`;
      const now = Date.now();
      this.failQueued(turnId, "StorageFailed", detail, now);
      const waiting = this.turnRow(turnId);
      const claimed =
        waiting?.state === "Offered" &&
        waiting.offer_sent === 0 &&
        waiting.host_id === session.host_id &&
        waiting.box_id === session.box_id;
      if (claimed) this.markOffered(turnId);
      const state = isCold(session.state) ? session.state : "Idle";
      if (claimed) await this.failTurn(tenantId, turnId, "StorageFailed", detail, iso(now), state);
      return null;
    });
  }

  private storeRun(turn: TurnRow, runs: RunModel): void {
    if (turn.model === runs.model && turn.model_source === runs.model_source) return;
    const run = { model: runs.model, modelSource: runs.model_source };
    const session = this.records.presentSession(turn.session_id);
    const follows = turn.model === session.model && turn.model_source === session.details.modelSource;
    if (!follows) {
      this.records.updateTurn(turn.turn_id, { details: run });
      return;
    }
    this.records.updateSession(turn.session_id, { model: runs.model, details: { modelSource: runs.model_source } });
    for (const each of this.inFlightTurns(turn.session_id)) {
      if (each.model === turn.model && each.model_source === turn.model_source)
        this.records.updateTurn(each.turn_id, { details: run });
    }
  }

  private async deliver(
    tenantId: string,
    session: SessionRow,
    turn: TurnRow,
    prompt: OfferedPrompt,
  ): Promise<OfferSent | "Refused" | "Unsent" | null> {
    if (turn.model_source === "Harness" && !(await this.unnamedModelHost(session.host_id))) return "Refused";
    const offer = await this.composeOffer(tenantId, session, turn, prompt);
    if (offer === null) return null;
    return this.reportRefusesOffer(session.host_id) ?? this.sendOffer(tenantId, turn.turn_id, session.host_id, offer);
  }

  private async dispatchOffer(tenantId: string, turnId: string, hostId: string, offer: StoredTurnOffer): Promise<void> {
    const sent = await this.sendOffer(tenantId, turnId, hostId, offer);
    const placed = { session_id: offer.sessionId, host_id: hostId, box_id: offer.boxId };
    if (sent !== "Offline" && sent !== "Unsent") return this.offerSettled(tenantId, turnId, placed, sent);
    this.requeue(turnId, placed, "Stopped");
    await this.wakeHosts(tenantId);
  }

  private async sendOffer(
    tenantId: string,
    turnId: string,
    hostId: string,
    offer: StoredTurnOffer,
  ): Promise<OfferSent | "Unsent"> {
    try {
      const prepared = await this.readyOffer(tenantId, turnId, hostId, offer.boxId).catch(async (error: unknown) => {
        await this.offerTryFailed(tenantId, turnId, hostId, offer.boxId, errorOf(error));
        return "Unsent" as const;
      });
      if (prepared === "Offline" || prepared === "Unsent") return prepared;
      const sent = await this.host(hostId).send(offer, preparedOffer(offer, prepared));
      if (sent === "Sent") this.forgetFailedTries(turnId);
      return sent === "Offline" ? "Unsent" : sent;
    } finally {
      this.dispatchingOffers.delete(turnId);
    }
  }

  private countFailedTry(turnId: string, error: Error): number {
    if (this.turnRow(turnId)?.state !== "Offered" && this.queuedAttempt(turnId) === null) return 0;
    const { offerTries } = tenantSchema;
    const { failedTries } = durableDb(this.ctx.storage, tenantSchema)
      .insert(offerTries)
      .values({ turnId, failedTries: 1 })
      .onConflictDoUpdate({ target: offerTries.turnId, set: { failedTries: query`${offerTries.failedTries} + 1` } })
      .returning({ failedTries: offerTries.failedTries })
      .get();
    console.error(`OfferFailed: try ${failedTries} of ${OFFER_TRIES} to offer turn ${turnId}: ${error.message}`);
    return failedTries;
  }

  private forgetFailedTries(turnId: string): void {
    const { offerTries } = tenantSchema;
    durableDb(this.ctx.storage, tenantSchema).delete(offerTries).where(eq(offerTries.turnId, turnId)).run();
  }

  private async offerTryFailed(
    tenantId: string,
    turnId: string,
    hostId: string,
    boxId: string,
    error: Error,
  ): Promise<void> {
    if (this.countFailedTry(turnId, error) < OFFER_TRIES) return;
    const reason = error instanceof SettingsUnreadError || storageFailed(error) ? "StorageFailed" : "Undelivered";
    const detail = `the control plane could not prepare the turn's offer in ${OFFER_TRIES} tries: ${error.message}; send the turn again`;
    await this.failUnprepared(tenantId, turnId, hostId, boxId, { kind: "Failed", reason, detail });
  }

  private async readyOffer(
    tenantId: string,
    turnId: string,
    hostId: string,
    boxId: string,
  ): Promise<PreparedOffer | "Offline" | "Unsent"> {
    if ((await this.host(hostId).raiseWake()) === false) return "Offline";
    const preparing = this.tryPrepareOffer(tenantId, turnId, hostId, boxId, Date.now());
    this.dispatchingOffers.set(turnId, { hostId, boxId, preparing });
    const prepared = await preparing;
    if (prepared.kind !== "Failed") return prepared;
    if ((await this.host(hostId).raiseWake()) === false) return "Unsent";
    return this.failUnprepared(tenantId, turnId, hostId, boxId, prepared);
  }

  private async dispatchAttempt(
    tenantId: string,
    session: SessionRow,
    turn: TurnRow,
    prompt: OfferedPrompt,
    previous: "Idle" | ColdSessionState,
    from: Placed,
    drain: Drain,
  ): Promise<"Requeued" | null> {
    const sent = await this.deliver(tenantId, session, turn, prompt);
    if (sent === null || sent === "Sent") return null;
    if (sent === "Incompatible") {
      await this.offerSettled(tenantId, turn.turn_id, session, sent);
      return null;
    }
    if (sent === "Unsent") {
      this.requeue(turn.turn_id, session, previous, from);
      this.drainCommitted(tenantId, drain);
      await this.wakeHosts(tenantId);
      return null;
    }
    drain.refused.add(session.host_id);
    if (!this.requeue(turn.turn_id, session, previous, from)) return null;
    if (previous !== "Idle") await this.wakeDiskShort(tenantId, [session.box_disk_mib]);
    this.drainCommitted(tenantId, drain);
    return "Requeued";
  }

  private reportRefusesOffer(hostId: string): "Refused" | null {
    const { hostDrains, hostReports } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const drain = db.select({ hostId: hostDrains.hostId }).from(hostDrains).where(eq(hostDrains.hostId, hostId)).get();
    if (drain !== undefined) return "Refused";
    const row = db
      .select({ reportedHealth: hostReports.reportedHealth, present: online() })
      .from(hostReports)
      .where(eq(hostReports.hostId, hostId))
      .get();
    if (row === undefined) return null;
    return row.reportedHealth !== "Healthy" || row.present === 0 ? "Refused" : null;
  }

  private async offerAfter(
    tenantId: string,
    session: SessionRow,
    turn: TurnRow,
    victims: HeldBox[],
    from: Placed = session,
  ): Promise<void> {
    if (victims.length === 0) return this.offer(tenantId, session, turn, from);

    this.records.updateTurn(turn.turn_id, { phase: "Waiting" });
    if ((await this.armOffer(tenantId, session, turn)) === null) return;
    await this.evictBoxes(tenantId, victims, Date.now());
  }

  protected async evictBoxes(tenantId: string, victims: HeldBox[], now: number): Promise<void> {
    for (const victim of victims) {
      const evicted = this.sessionRow(victim.sessionId);
      if (evicted === null) throw new Error(`session ${victim.sessionId} was picked for eviction and then not found`);
      await this.startBoxEviction(tenantId, evicted, now);
    }
  }

  private async startBoxEviction(tenantId: string, evicted: SessionRow, now: number): Promise<void> {
    if (evicted.state !== "Idle" && evicted.state !== "Suspended") return;
    const started = this.records.transaction(() => {
      if (this.stoppingOn(evicted.host_id)) return false;
      this.setSessionState(evicted.session_id, "Stopping", now);
      if (evicted.state === "Idle") this.markSuspend(evicted);
      return true;
    });
    if (started) await this.stopBox(tenantId, evicted);
  }

  private async relievePressure(tenantId: string, hostId: string, now: number): Promise<void> {
    const heard = this.hostHeadroom(hostId);
    const kind = heard === undefined ? null : pressureKind(heard);
    const deteriorated = heard?.reported_health === "Deteriorated";
    if (heard === undefined || (kind === null && !deteriorated) || this.stoppingOn(hostId)) return;
    if (kind === "Disk") {
      const [earliest] = this.retainedDisks(hostId);
      if (earliest !== undefined) return this.evictBoxes(tenantId, [earliest], now);
      if (!deteriorated) return;
    }
    const oldest = this.oldestIdleBox(hostId);
    if (oldest !== undefined) return this.evictBoxes(tenantId, [oldest], now);
    if (kind === "Memory") await this.evictRunning(tenantId, hostId, heard.memoryAvailableMib, now);
  }

  private async evictRunning(tenantId: string, hostId: string, memoryAvailableMib: number, now: number): Promise<void> {
    const [youngest] = this.records
      .openSessions(hostId)
      .filter((session) => session.state === "Running")
      .flatMap((session) => this.runningTurn(session) ?? [])
      .sort((a, b) => b.updated_at - a.updated_at || (a.turn_id < b.turn_id ? 1 : -1));
    if (youngest === undefined) return;
    const host = await this.hostName(tenantId, hostId);
    await this.adoptOrderOf(youngest.session_id);
    const resumes =
      this.setupBuild(youngest.session_id) === null ? "; the next turn resumes from the snapshot of its work" : "";
    const detail = `host ${host} ran short of memory with ${memoryAvailableMib} MiB free, under the ${HOST_PRESSURE_FLOOR_MIB} MiB floor, so the control plane evicted the session's box while the turn ran${resumes}`;
    this.markSuspend(youngest);
    await this.failTurn(
      tenantId,
      youngest.turn_id,
      "Evicted",
      detail,
      iso(now),
      "Stopping",
      undefined,
      undefined,
      true,
    );
  }

  private runningTurn(session: SessionRecord): TurnRow | null {
    const running = this.inFlightOf(session).find((turn) => turn.state === "Running");
    return running?.host_id === session.hostId && running.box_id === session.boxId ? running : null;
  }

  protected waitingTurns(sessionId: string): string[] {
    const [head, ...rest] = this.inFlightTurns(sessionId);
    if (head === undefined) return [];
    const state = this.sessionRow(sessionId)?.state;
    const held =
      head.state === "Offered" &&
      head.offer_sent === 0 &&
      (state === "Idle" || state === "Stopping" || (state !== undefined && isCold(state)));
    return (held ? [head, ...rest] : rest).map((row) => row.turn_id);
  }

  private nextQueued(sessionId: string): string | null {
    const [head] = this.inFlightTurns(sessionId);
    if (head === undefined || head.state !== "Offered") return null;
    if (head.offer_sent === 1) return null;
    return head.turn_id;
  }

  protected takeNextWaiting(sessionId: string, now: number): string | null {
    const next = this.nextQueued(sessionId);
    if (next === null) return null;
    const session = this.sessionRow(sessionId);
    if (session === null) throw new Error(`session ${sessionId} vanished while turn ${next} waited for it`);
    if (session.state === "Failed") {
      const failure = this.sessionFailure(sessionId);
      const detail = `the session failed ${failure.reason} before this turn started, so it never ran: ${failure.detail}`;
      for (const { turn_id: turnId } of this.inFlightTurns(sessionId)) {
        this.cancelWaiting(sessionId, turnId, failure.reason, detail, now);
      }
      return null;
    }
    return next;
  }

  protected async startWaiting(tenantId: string, sessionId: string, turnId: string): Promise<void> {
    if (this.sessionRow(sessionId)?.state !== "Stopping") return this.runQueued(tenantId, turnId);
  }

  protected cancelWaiting(
    sessionId: string,
    turnId: string,
    reason: TurnFailureReason,
    detail: string,
    now: number,
  ): void {
    this.recordTurnFailure(sessionId, turnId, reason, detail, iso(now), 0, now, reasonAdvancesStreak(reason));
    if (this.records.presentTurn(turnId).details.previousTurnId !== undefined) return;
    const fault = setupTurnFault(reason, detail);
    if (this.recordBuildFailure(sessionId, "Dispatch", `turn ${turnId} failed ${reason}: ${detail}`, fault, now))
      this.lifecycleAlarmDirty = true;
  }

  private recordTurnFailure(
    sessionId: string,
    turnId: string,
    reason: TurnFailureReason,
    fullDetail: string,
    failedAt: string,
    lineCount: number,
    now: number,
    advancesStreak: boolean,
  ): void {
    this.writeTurnFailure(turnId, reason, fullDetail, failedAt, lineCount, now);
    this.appendTurnFailed(sessionId, turnId, reason, fullDetail, now, advancesStreak);
  }

  private appendTurnFailed(
    sessionId: string,
    turnId: string,
    reason: TurnFailureReason,
    fullDetail: string,
    now: number,
    advancesStreak: boolean,
  ): void {
    const detail = turnFailureDetail(fullDetail);
    this.appendEvent({ event: "TurnFailed", turnId, sessionId, reason, detail, ...this.missedSteers(turnId) }, now);
    this.turnSettled({ kind: "Failed", sessionId, turnId, reason, detail, advancesStreak }, now);
  }

  protected resends({ session_id: sessionId }: TurnRow): boolean {
    return this.nextQueued(sessionId) === null;
  }

  protected survivesArchive(_turnId: string): boolean {
    return false;
  }

  protected turnSettled(_settled: TurnSettled, _now: number): void {
    return;
  }

  protected startPlaced(_sessionId: string, _subscriptions: SubscriptionRecord[], _now: number): void {
    return;
  }

  protected startEnded(_sessionId: string, _reason: "SessionArchived" | "SessionFailed", _now: number): void {
    return;
  }

  private failQueued(turnId: string, reason: TurnFailureReason, fullDetail: string, now: number): null {
    this.records.transaction(() => {
      const { queuedStarts } = tenantSchema;
      const failed = durableDb(this.ctx.storage, tenantSchema)
        .update(queuedStarts)
        .set({ failureReason: reason, failureDetail: turnFailureDetail(fullDetail), failedAt: iso(now) })
        .where(and(eq(queuedStarts.turnId, turnId), isNull(queuedStarts.failedAt)))
        .returning({ session_id: queuedStarts.sessionId })
        .get();
      if (failed === undefined) return;
      this.startEnded(failed.session_id, "SessionFailed", now);
      this.forgetFailedTries(turnId);
      const sends = this.queuedSends(failed.session_id).filter((send) => lostSend(send).failure === undefined);
      for (const failedId of [turnId, ...sends.map((send) => send.turn_id)]) {
        this.appendTurnFailed(failed.session_id, failedId, reason, fullDetail, now, reasonAdvancesStreak(reason));
      }
    });
    return null;
  }

  private writeTurnFailure(
    turnId: string,
    reason: TurnFailureReason,
    fullDetail: string,
    failedAt: string,
    lineCount: number,
    now: number,
  ): void {
    const offered = this.presentTurnRow(turnId).offer_sent === 1;
    this.forgetFailedTries(turnId);
    this.records.updateTurn(turnId, {
      state: "Failed",
      lineCount,
      updatedAt: now,
      details: { failure: { reason, detail: turnFailureDetail(fullDetail), failedAt, createdAt: now, offered } },
    });
  }

  private budgetStart(turn: TurnRow): number {
    const session = this.records.presentSession(turn.session_id);
    let start = turn.created_at;
    for (const earlier of this.records.newestFirst(session, turn.turn_id)) {
      if (inFlight(earlier)) continue;
      start = Math.max(start, earlier.updatedAt);
      if (reachedHost(earlier)) break;
    }
    return start;
  }

  private async runQueued(tenantId: string, turnId: string, drain: Drain = newDrain()): Promise<void> {
    for (let attempt = 0; attempt < DISPATCH_ATTEMPTS; attempt++) {
      if ((await this.attempt(tenantId, turnId, drain)) !== "Requeued") return;
    }
  }

  private async drainReads(tenantId: string, drain: Drain): Promise<DrainReads> {
    if (drain.reads !== null) return drain.reads;
    const usages = this.listHostUsage(tenantId);
    const held = this.heldBoxes();
    drain.reads = { hosts: withReportedHealth(await listHosts(this.env, tenantId), usages), usages, held };
    return drain.reads;
  }

  private drainCommitted(tenantId: string, drain: Drain): void {
    if (drain.reads === null) return;
    drain.reads = { ...drain.reads, usages: this.listHostUsage(tenantId), held: this.heldBoxes() };
  }

  private async attempt(tenantId: string, turnId: string, drain: Drain): Promise<"Requeued" | null> {
    const queued = this.queuedAttempt(turnId);
    const turn = queued === null ? this.turnRow(turnId) : null;
    const session = queued?.session ?? (turn === null ? null : this.sessionRow(turn.session_id));
    if (session === null || (queued === null && turn?.state !== "Offered")) return null;
    const gone = session.state === "Idle" && !this.hostPresent(session.host_id);
    if (gone && this.unstoredWork(this.records.presentSession(session.session_id))) return null;
    const now = Date.now();
    const runs = await this.offerModel(tenantId, turnId, session, turn ?? session, drain);
    if (runs === null) return null;
    const leaves =
      gone || (session.state === "Idle" && this.hostHeadroom(session.host_id)?.reported_health === "Deteriorated");
    if (session.state === "Idle" && !leaves) {
      if (drain.refused.has(session.host_id) || this.reportRefusesOffer(session.host_id) === "Refused") return null;
      if (session.harness === "Antigravity") {
        const { hosts, usages } = await this.drainReads(tenantId, drain);
        const eligible = this.harnessHosts(session.harness, hosts, usages);
        if (!eligible.some(({ hostId }) => hostId === session.host_id)) {
          if (drain.failsWaiting) await this.sendSettled(tenantId, turnId, session.host_id, "Incompatible");
          return null;
        }
      }
      if (runs.model_source === "Harness" && !(await this.unnamedModelHost(session.host_id)))
        return this.leaveHost(tenantId, session.session_id, runs, drain, now);
      return this.commitAttempt(tenantId, session, turnId, runs, { kind: "Warm" }, drain, now);
    }
    if (!leaves && !isCold(session.state)) return null;
    const image = await this.imageAvailability(session.harness, this.bootEntry(session.harness).harnessVersion, now);
    const { hosts: fleet, usages, held } = await this.drainReads(tenantId, drain);
    const hosts = this.buildHosts(session, this.harnessHosts(session.harness, fleet, usages), usages);
    const current = queued === null ? this.sessionRow(session.session_id) : this.queuedAttempt(turnId)?.session;
    const waits =
      current?.next_box_memory_mib === session.next_box_memory_mib &&
      (queued !== null || (this.turnRow(turnId)?.state === "Offered" && (leaves || isCold(current.state))));
    if (!waits || this.awaitsKeyRead(session.session_id)) return null;
    if (image.kind === "ReleaseUnreadable") {
      if (!isCold(session.state) || !drain.failsWaiting) return null;
      if (queued !== null) return this.failQueued(turnId, "ImageNotReleased", image.detail, now);
      await this.failTurn(tenantId, turnId, "ImageNotReleased", image.detail, iso(now), session.state);
      return null;
    }
    const retained = this.retainedDisks().filter((each) => each.sessionId !== session.session_id);
    const place = (candidates: HostRecord[]) =>
      placeSession(candidates, usages, image.image, () => nextBoxSizeOf(session), held, retained);
    const discarding = this.discardingHosts(session.session_id);
    const open = this.takingHosts(runs, hosts, usages).filter(
      ({ hostId }) =>
        !drain.refused.has(hostId) && !discarding.has(hostId) && !this.refusedTurns.get(hostId)?.has(turnId),
    );
    const stays =
      session.state === "Archived"
        ? null
        : place(open.filter((host) => host.hostId === session.host_id && host.state === "Online"));
    const placement = stays?.kind === "Placed" && stays.evict.length === 0 ? stays : place(open);
    if (leaves && !gone) {
      if (placement.kind === "Refused" || placement.evict.length > 0) return null;
      return this.leaveHost(tenantId, session.session_id, runs, drain, now);
    }
    if (!gone && this.holdsTurn(session, turnId, placement, hosts, usages, image.image, now)) return null;
    if (placement.kind === "Refused") {
      if (!isCold(session.state) || !drain.failsWaiting) return null;
      const detail = `no host of your tenant can ever take this box: ${placement.hosts.map(why).join(", ")}; ${refusedAction(placement.hosts, "send the turn again")}`;
      if (queued !== null) return this.failQueued(turnId, "PoolExhausted", detail, now);
      await this.failTurn(tenantId, turnId, "PoolExhausted", detail, iso(now), session.state);
      return null;
    }
    if (placement.evict.length > 0) {
      if (!drain.evicts) return null;
      await this.evictBoxes(tenantId, placement.evict, now);
      this.drainCommitted(tenantId, drain);
      return null;
    }
    const boxId = queued?.session.box_id ?? newId();
    const target: AttemptTarget = { kind: "Placed", host: placement.host, boxId };
    return this.commitAttempt(tenantId, session, turnId, runs, target, drain, now, queued);
  }

  private async leaveHost(
    tenantId: string,
    sessionId: string,
    runs: RunModel,
    drain: Drain,
    now: number,
  ): Promise<null> {
    const { hosts, usages } = await this.drainReads(tenantId, drain);
    if (this.takingHosts(runs, hosts, usages).length === 0) return null;
    const session = this.records.session(sessionId);
    if (session?.state !== "Idle" || evictionFailed(session)) return null;
    await this.startBoxEviction(tenantId, toSessionRow(session), now);
    this.drainCommitted(tenantId, drain);
    return null;
  }

  private queuedStartRow(
    key: "session_id" | "turn_id",
    id: string,
  ): (QueuedStartView & Omit<QueuedAttempt, "take"> & { lined: boolean }) | null {
    const { queuedStarts } = tenantSchema;
    const row = durableDb(this.ctx.storage, tenantSchema)
      .select({
        session_id: queuedStarts.sessionId,
        turn_id: queuedStarts.turnId,
        input: queuedStarts.input,
        created_at: queuedStarts.createdAt,
        failure_reason: queuedStarts.failureReason,
        failure_detail: queuedStarts.failureDetail,
        failed_at: queuedStarts.failedAt,
      })
      .from(queuedStarts)
      .where(eq(key === "session_id" ? queuedStarts.sessionId : queuedStarts.turnId, id))
      .get();
    if (row === undefined) return null;
    const start: QueuedStart = JSON.parse(row.input);
    const lined = this.line.turn(row.turn_id) !== null;
    const state = row.failed_at === null || lined ? "Stopped" : "Failed";
    const session = { ...startRow(row.session_id, start, "", start.boxId, row.created_at), state };
    return { ...row, lined, session, start };
  }

  protected queuedTags(): string[][] {
    const { lineTurns, queuedStarts } = tenantSchema;
    return durableDb(this.ctx.storage, tenantSchema)
      .select({ input: queuedStarts.input })
      .from(queuedStarts)
      .leftJoin(lineTurns, eq(lineTurns.turnId, queuedStarts.turnId))
      .where(or(isNull(queuedStarts.failedAt), isNotNull(lineTurns.turnId)))
      .all()
      .map(({ input }) => (JSON.parse(input) as QueuedStart).tags);
  }

  private queuesStart(sessionId: string): boolean {
    return this.queuedStartRow("session_id", sessionId) !== null;
  }

  private queuedAttempt(turnId: string): QueuedAttempt | null {
    const queued = this.queuedStartRow("turn_id", turnId);
    return queued?.failed_at === null
      ? { ...queued, take: () => this.takeQueuedStart(turnId, queued.start.box) }
      : null;
  }

  private takeQueuedStart(turnId: string, { boxMemoryMib }: BoxSize): boolean {
    const { queuedStarts } = tenantSchema;
    return (
      durableDb(this.ctx.storage, tenantSchema)
        .delete(queuedStarts)
        .where(
          and(
            eq(queuedStarts.turnId, turnId),
            isNull(queuedStarts.failedAt),
            eq(query`json_extract(${queuedStarts.input}, '$.box.boxMemoryMib')`, boxMemoryMib),
          ),
        )
        .returning({ turnId: queuedStarts.turnId })
        .get() !== undefined
    );
  }

  private async commitAttempt(
    tenantId: string,
    session: SessionRow,
    turnId: string,
    runs: RunModel,
    target: AttemptTarget,
    drain: Drain,
    now: number,
    queued: QueuedAttempt | null = null,
  ): Promise<"Requeued" | null> {
    const previous: "Idle" | ColdSessionState =
      target.kind === "Warm" ? "Idle" : isCold(session.state) ? session.state : "Stopped";
    const boxed = target.kind === "Warm" ? session : inNextBox(session, target.host.hostId, target.boxId);
    const moved: SessionRow = { ...boxed, state: "Running" };
    const { host_id: hostId, box_id: boxId, box_memory_mib: boxMemoryMib } = moved;
    await this.host(hostId).raiseWake();
    const leftBox = target.kind === "Placed" && !isCold(session.state);
    const from = leftBox ? `host ${await this.hostName(tenantId, session.host_id)}` : "";
    const texts = await this.textsOf(session.session_id);
    const committed = this.records.transaction(() => {
      if (target.kind === "Placed") {
        const [usage] = this.hostUsageWithout(tenantId, session.session_id, hostId);
        if (!("evict" in placeOn(usage, target.host, boxSizeOf(moved), []))) return null;
      }
      if (queued !== null) {
        const sends = this.queuedSends(session.session_id);
        const subscriptions = this.records.queuedSubscriptions(session.session_id);
        if (!queued.take()) return null;
        this.insertStart({ ...moved, ...runs, updated_at: now }, turnId, queued.start);
        const prompt = this.fold(session.harness, this.markOffered(turnId), true, texts);
        for (const send of sends) {
          this.newTurn(
            this.records.presentSession(session.session_id),
            hostId,
            boxId,
            JSON.parse(send.send),
            send.created_at,
            JSON.parse(send.caller),
            send.turn_id,
          );
        }
        this.startPlaced(session.session_id, subscriptions, now);
        return { prompt, turn: this.presentTurnRow(turnId) };
      }
      const turn = this.turnRow(turnId);
      if (turn?.state !== "Offered" || turn.offer_sent === 1) return null;
      if (this.deleting.has(session.session_id) || this.awaitsKeyRead(session.session_id)) return null;
      const current = this.records.session(session.session_id);
      if (current === null || current.updatedAt !== session.updated_at) return null;
      if (target.kind === "Placed" && leftBox) this.settleSnapshotRequests(session, from, target.host.name, iso(now));
      const name = this.wakeName(current);
      this.records.updateSession(current.sessionId, {
        state: "Running",
        hostId,
        boxId,
        boxMemoryMib,
        updatedAt: now,
        details: { name },
      });
      this.records.updateTurn(turnId, { hostId, boxId, phase: "Offered", unheldHeartbeats: 0, updatedAt: now });
      this.storeRun(turn, runs);
      const prompt = this.fold(session.harness, this.presentTurnRow(turnId), true, texts);
      return { prompt, turn: this.presentTurnRow(turnId) };
    });
    if (committed === null) return null;
    await this.discardLeftDisk(session.session_id, hostId);
    if (leftBox) await this.discardBox(session.session_id, session.host_id, session.box_id);
    this.drainCommitted(tenantId, drain);
    return this.dispatchAttempt(tenantId, moved, committed.turn, committed.prompt, previous, session, drain);
  }

  private requeue(
    turnId: string,
    attempt: Pick<SessionRow, "session_id" | "host_id" | "box_id">,
    previous: "Idle" | ColdSessionState,
    from: Placed = attempt,
  ): boolean {
    const now = Date.now();
    const restored = previous === "Suspended" ? from : attempt;
    return this.records.transaction(() => {
      const turn = this.turnRow(turnId);
      if (
        turn?.state !== "Offered" ||
        turn.offer_sent === 0 ||
        turn.host_id !== attempt.host_id ||
        turn.box_id !== attempt.box_id
      )
        return false;
      this.offeringTurns.delete(turnId);
      this.records.updateTurn(turnId, { phase: "Waiting", unheldHeartbeats: 0, updatedAt: now });
      this.lifecycleAlarmDirty ||= this.setupBuild(attempt.session_id) !== null;
      const session = this.records.presentSession(attempt.session_id);
      if (session.hostId === attempt.host_id && session.boxId === attempt.box_id)
        this.records.updateSession(session.sessionId, {
          state: previous,
          hostId: restored.host_id,
          boxId: restored.box_id,
          updatedAt: now,
        });
      return true;
    });
  }

  private async evictionSettled(tenantId: string, sessionId: string): Promise<void> {
    const settled = this.sessionRow(sessionId);
    if (settled?.state === "Stopping") return;
    const freed = settled?.state === "Stopped" || settled?.state === "Suspended";
    const next = freed ? null : this.nextQueued(sessionId);
    if (next !== null) await this.runQueued(tenantId, next);
    if (settled === null) return;
    await this.roomAvailable(tenantId, settled.host_id, freed, false);
  }

  protected async roomAvailable(tenantId: string, hostId: string, held: boolean, evicts = true): Promise<void> {
    await this.offerRoomed(tenantId, hostId, "Wait");
    await this.offerRoomedSetup(tenantId, hostId, "Wait");
    if (held) await this.offerHeld(tenantId, null, { ...newDrain(), evicts });
  }

  protected async offerHeld(tenantId: string, sessionIds: string[] | null, drain: Drain = newDrain()): Promise<void> {
    const tried = new Set<string>();
    for (;;) {
      const head = this.waitingHeads(sessionIds).find(({ turnId }) => !tried.has(turnId));
      if (head === undefined) return;
      tried.add(head.turnId);
      await this.runQueued(tenantId, head.turnId, drain);
    }
  }

  private waitingHeads(sessionIds: string[] | null): { turnId: string; createdAt: number; builds: boolean }[] {
    const { queuedStarts } = tenantSchema;
    const placed = this.waitingSessions(sessionIds).flatMap((session) => {
      if (session.state !== "Idle" && !isCold(session.state)) return [];
      const [head] = this.inFlightOf(session);
      return head?.state === "Offered" && head.offer_sent === 0
        ? [
            {
              turnId: head.turn_id,
              createdAt: head.created_at,
              builds: this.setupBuild(session.sessionId) !== null,
            },
          ]
        : [];
    });
    const queued = durableDb(this.ctx.storage, tenantSchema)
      .select({ turnId: queuedStarts.turnId, createdAt: queuedStarts.createdAt })
      .from(queuedStarts)
      .where(
        and(
          isNull(queuedStarts.failedAt),
          sessionIds === null ? undefined : inJsonList(queuedStarts.sessionId, sessionIds),
        ),
      )
      .orderBy(asc(queuedStarts.createdAt), asc(rowId(queuedStarts)))
      .all();
    return [...placed, ...queued.map((start) => ({ ...start, builds: false }))].sort(
      (a, b) => Number(b.builds) - Number(a.builds) || a.createdAt - b.createdAt,
    );
  }

  private waitingSessions(sessionIds: string[] | null): SessionRecord[] {
    const sessions = sessionIds === null ? this.records.openSessions() : this.records.sessions(sessionIds);
    return sessions.filter((session) => session.details.openTurnIds.length > 0);
  }

  private holdsTurn(
    session: SessionRow,
    turnId: string,
    placement: Placement,
    hosts: HostRecord[],
    usages: ReportedHostUsage[],
    image: ImageAvailability,
    now: number,
  ): boolean {
    const boxes = [nextBoxSizeOf(session), boxSizeOf(session)];
    if (placement.kind !== "Refused" || !boxes.some((box) => this.fitsSomeHost(hosts, usages, image, box)))
      return false;
    this.records.transaction(() => {
      if (this.turnRow(turnId)?.offer_sent === 1)
        this.records.updateTurn(turnId, { phase: "Waiting", unheldHeartbeats: 0 });
      if (!isCold(session.state)) this.setSessionState(session.session_id, "Stopped", now);
    });
    return true;
  }

  private fitsSomeHost(
    hosts: HostRecord[],
    usages: ReportedHostUsage[],
    image: ImageAvailability,
    box: BoxSize,
  ): boolean {
    return neverPlaceable(hosts, usages, image, box) === null;
  }

  protected becamePresent(heard: { present: number } | undefined): boolean {
    return heard === undefined || heard.present === 0;
  }

  private waitingTurn(hostId: string): TurnRow | undefined {
    return this.records
      .openSessions(hostId)
      .filter((session) => session.state === "Starting" || session.state === "Running")
      .flatMap((session) => {
        const [head] = this.inFlightOf(session);
        return head?.state === "Offered" &&
          head.offer_sent === 0 &&
          head.host_id === hostId &&
          head.box_id === session.boxId
          ? [head]
          : [];
      })
      .sort((a, b) => a.created_at - b.created_at)[0];
  }

  private async offerRoomed(tenantId: string, hostId: string, onShort: "Wait" | "Release"): Promise<void> {
    for (;;) {
      if (this.waitingTurn(hostId) === undefined) return;
      const host = await this.hostEntry(tenantId, hostId);
      const turn = this.waitingTurn(hostId);
      if (turn === undefined) return;
      const session = toSessionRow(this.records.presentSession(turn.session_id));
      const [usage] = this.hostUsageWithout(tenantId, session.session_id, hostId);
      if (usage === undefined) return;
      const box = boxSizeOf(session);
      const short = shortOf(usage, host, box);
      if (short === null) {
        await this.offer(tenantId, session, turn);
        if (this.waitingTurn(hostId)?.turn_id === turn.turn_id) return;
        continue;
      }
      if (onShort === "Wait" || this.stoppingOn(hostId) || keepsPausedWait(host, usage, box)) return;
      this.records.updateSession(session.session_id, { state: "Stopped" });
    }
  }

  protected resentBy(turn: TurnRecord): { sender: SentBy; caller: TenantInput<"sendTurn">["caller"] } {
    const session = this.records.presentSession(turn.sessionId);
    const notice = noticeOf(this.records, turn.sessionId, turn.turnId);
    const sender: SentBy =
      notice === undefined
        ? (senderOf(turn.details, session) ?? { kind: "ControlPlane" })
        : { kind: "WakeNotice", wakeNames: notice.wakeNames };
    const caller =
      sender.kind === "Person" || sender.kind === "Turn"
        ? sender
        : { kind: "Person" as const, principalId: session.principalId };
    return { sender, caller };
  }

  protected stoppingOn(hostId: string): boolean {
    return this.records.openSessions(hostId).some((session) => session.state === "Stopping");
  }

  private async offerSettled(
    tenantId: string,
    turnId: string,
    { host_id: hostId, box_id: boxId }: Placed,
    sent: Exclude<OfferSent, "Offline">,
  ): Promise<void> {
    const turn = this.turnRow(turnId);
    if (turn?.offer_sent !== 1 || turn.host_id !== hostId || turn.box_id !== boxId) return;
    await this.sendSettled(tenantId, turnId, hostId, sent);
  }

  private async sendSettled(
    tenantId: string,
    turnId: string,
    hostId: string,
    sent: Exclude<OfferSent, "Offline">,
  ): Promise<void> {
    if (sent === "Sent") return;
    const host = (await hostOf(this.env.DB, tenantId, hostId))?.name ?? hostId;
    const turn = this.turnRow(turnId);
    if (turn === null || !IN_FLIGHT.includes(turn.state)) return;
    const detail = `host ${host} cannot run Antigravity on its current connection; update the supervisor and send the turn again`;
    await this.failTurn(tenantId, turnId, "HostUpdating", detail, iso(Date.now()));
  }

  private async armOffer(tenantId: string, session: SessionRow, turn: TurnRow): Promise<StoredTurnOffer | null> {
    const offer = await this.composeOffer(tenantId, session, turn);
    if (offer === null) return null;
    return offer;
  }

  private async composeOffer(
    tenantId: string,
    session: SessionRow,
    turn: TurnRow,
    folded?: OfferedPrompt,
  ): Promise<StoredTurnOffer | null> {
    const prompt = folded ?? this.fold(session.harness, turn, false, await this.textsOf(turn.session_id));
    const composed = this.offerMessage(session, turn, prompt);
    if (composed.kind === "Composed") return composed.offer;
    const detail = `the turn's offer could not be composed, so it never reached a host; report this to the tumpel maintainers, then send the turn again: ${composed.cause}`;
    await this.failTurn(
      tenantId,
      turn.turn_id,
      "Undelivered",
      boundedTo(TurnFailedEventSchema.shape.detail.maxLength, detail),
      iso(Date.now()),
    );
    return null;
  }

  private offerMessage(
    session: SessionRow,
    turn: TurnRow,
    prompt: OfferedPrompt,
  ): { kind: "Composed"; offer: StoredTurnOffer } | { kind: "Uncomposable"; cause: string } {
    if (prompt.kind === "Uncomposable") return prompt;
    const build = this.setupBuild(session.session_id);
    const offer: StoredTurnOffer = {
      type: "TurnOffer",
      turnId: turn.turn_id,
      sessionId: session.session_id,
      boxId: session.box_id,
      repository: session.repository,
      harness: HarnessSchema.parse(session.harness),
      harnessVersion: session.harness_version,
      ...(turn.model_source === "Harness" ? {} : { model: turn.model }),
      prompt: prompt.prompt,
      boxMemoryMib: session.box_memory_mib,
      boxDiskMib: session.box_disk_mib,
      boxRetention: "Warm",
      turnSeconds: settingsOf(this.env).turnTotalBudgetSeconds,
      idleSeconds: this.resolvedLifecycle(session.persona_id).idleSeconds,
      ...(build === null ? {} : { prebuildCommitSha: build.headSha }),
    };
    return { kind: "Composed", offer };
  }

  protected newTurn(
    session: SessionRecord,
    hostId: string,
    boxId: string,
    send: TurnSend,
    now: number,
    sender: SentBy,
    turnId: string = newId(),
  ): TurnRow {
    const { sessionId } = session;
    const notice = downConnectorNotice(connectorUses(this.ctx.storage, session.details.connectorIds));
    const prompt = send.prompt === "" ? "" : noticed(send.prompt, notice);
    if (send.model !== undefined)
      this.records.updateSession(sessionId, { model: send.model, details: { modelSource: "Call" } });
    this.records.updateSession(sessionId, { details: { resend: undefined, stoppedByPerson: false } });
    const turn = this.records.insertTurn({
      turnId,
      sessionId,
      hostId,
      boxId,
      prompt,
      createdAt: now,
      details: {
        ...emptyTurnDetails,
        model: send.model ?? session.model,
        modelSource: send.model === undefined ? session.details.modelSource : "Call",
        goal: send.goal,
        warning: notice ?? undefined,
        ...sentDetails(sender),
      },
    });
    if (sender.kind === "WakeNotice") noticeQueued(this.records, sessionId, { turnId, wakeNames: sender.wakeNames });
    return this.turnOf(turn);
  }

  private namesOnlyTold(sessionId: string, turnId: string): string[] | undefined {
    const notice = noticeOf(this.records, sessionId, turnId);
    if (notice === undefined || this.records.presentTurn(turnId).details.foldedTurnIds.length > 0) return undefined;
    const { turnSteers: steers } = tenantSchema;
    const steer = durableDb(this.ctx.storage, tenantSchema)
      .select({ steerId: steers.steerId })
      .from(steers)
      .where(eq(steers.turnId, turnId))
      .limit(1)
      .get();
    return steer === undefined ? notice.wakeNames : undefined;
  }

  protected wakeRefused(caller: { sessionId: string; turnId: string }, wakeName: string): void {
    if (this.namesOnlyTold(caller.sessionId, caller.turnId) === undefined)
      keepRefusedWake(this.records, caller, wakeName);
  }

  private tellRefusedWakes(sessionId: string, endedTurnId: string, now: number): void {
    const wakeNames = refusedWakeNames(this.records, sessionId);
    const told = this.namesOnlyTold(sessionId, endedTurnId) ?? [];
    if (wakeNames.every((wakeName) => told.includes(wakeName))) return;
    const prompt = refusedWakesPrompt(wakeNames);
    const waiting = waitingNotice(this.records, sessionId);
    if (waiting !== null) {
      const { turnId, details } = waiting;
      const { warning } = details;
      this.records.updateTurn(turnId, { prompt: warning === undefined ? prompt : `${prompt}\n\n${warning}` });
      noticeQueued(this.records, sessionId, { turnId, wakeNames });
      return;
    }
    const session = this.records.presentSession(sessionId);
    this.newTurn(session, session.hostId, session.boxId, { prompt }, now, { kind: "WakeNotice", wakeNames });
  }

  protected abstract releaseRoom(hostId: string, code: ReleaseCode): void;

  protected abstract offerRoomedSetup(tenantId: string, hostId: string, onShort: "Wait" | "Fail"): Promise<void>;

  protected hostHeadroom(hostId: string): (HostHeadroom & HeardReport) | undefined {
    const { hostDiskFree, hostReports } = tenantSchema;
    const row = durableDb(this.ctx.storage, tenantSchema)
      .select({
        reported_health: query<HostReportedHealth>`${hostReports.reportedHealth}`,
        memory_held_mib: hostReports.memoryHeldMib,
        memory_budget_mib: hostReports.memoryBudgetMib,
        disk_held_mib: query<number>`${hostReports.diskHeldMib} + ${hostReports.suspendedDiskMib}`,
        disk_budget_mib: hostReports.diskBudgetMib,
        heard_at: hostReports.heardAt,
        present: online(),
        channel_protocol: hostReports.channelProtocol,
        memory_available_mib: hostReports.memoryAvailableMib,
        disk_available_mib: hostDiskFree.diskAvailableMib,
        disk_floor_mib: hostDiskFree.diskFloorMib,
      })
      .from(hostReports)
      .leftJoin(hostDiskFree, eq(hostDiskFree.hostId, hostReports.hostId))
      .where(eq(hostReports.hostId, hostId))
      .get();
    return row === undefined
      ? undefined
      : { ...row, memoryAvailableMib: row.memory_available_mib, diskFree: storedDiskFree(row) };
  }

  private headroomChanged(hostId: string, before: HostHeadroom): void {
    const after = this.hostHeadroom(hostId);
    if (after === undefined) throw new Error(`host ${hostId} has no committed report`);
    const code = roomFreed(before, after);
    if (code !== null) this.releaseRoom(hostId, code);
  }

  private reportHost(hostId: string, report: HostReport): void {
    const { hostReports } = tenantSchema;
    const { boxCapacity, channelProtocol, now, usage } = report;
    const values = {
      boxCapacity,
      channelProtocol,
      memoryBudgetMib: query`${usage.memoryBudgetMib ?? null}`,
      memoryHeldMib: query`${usage.memoryHeldMib ?? null}`,
      memoryAvailableMib: usage.memoryAvailableMib,
      diskBudgetMib: query`${usage.diskBudgetMib ?? null}`,
      diskHeldMib: usage.diskHeldMib,
      loadAverage: usage.loadAverage,
      heardAt: now,
      present: 1,
      suspendedDiskMib: usage.suspendedDiskMib ?? 0,
    };
    durableDb(this.ctx.storage, tenantSchema)
      .insert(hostReports)
      .values({ hostId, createdAt: now, ...values })
      .onConflictDoUpdate({
        target: hostReports.hostId,
        set: values,
        setWhere: or(
          eq(hostReports.present, 0),
          ne(hostReports.boxCapacity, values.boxCapacity),
          ne(hostReports.channelProtocol, values.channelProtocol),
          ne(hostReports.memoryBudgetMib, values.memoryBudgetMib),
          ne(hostReports.memoryHeldMib, values.memoryHeldMib),
          ne(hostReports.memoryAvailableMib, values.memoryAvailableMib),
          ne(hostReports.diskBudgetMib, values.diskBudgetMib),
          ne(hostReports.diskHeldMib, values.diskHeldMib),
          ne(hostReports.loadAverage, values.loadAverage),
          ne(hostReports.suspendedDiskMib, values.suspendedDiskMib),
        ),
      })
      .run();
  }

  private reportDiskFree(hostId: string, diskFree: HostDiskFree): number {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const { hostDiskFree } = tenantSchema;
    if (diskFree.state === "NotReported") {
      return db
        .delete(hostDiskFree)
        .where(eq(hostDiskFree.hostId, hostId))
        .returning({ hostId: hostDiskFree.hostId })
        .all().length;
    }
    const { diskAvailableMib, diskFloorMib } = diskFree;
    return db
      .insert(hostDiskFree)
      .values({ hostId, diskAvailableMib, diskFloorMib })
      .onConflictDoUpdate({
        target: hostDiskFree.hostId,
        set: { diskAvailableMib, diskFloorMib },
        setWhere: or(ne(hostDiskFree.diskFloorMib, diskFloorMib), ne(hostDiskFree.diskAvailableMib, diskAvailableMib)),
      })
      .returning({ hostId: hostDiskFree.hostId })
      .all().length;
  }

  private inFlightOn(hostId: string): TurnRow[] {
    return this.records
      .openSessions(hostId)
      .flatMap((session) => this.inFlightOf(session))
      .filter((turn) => turn.host_id === hostId);
  }

  private unheldTurns(turns: TurnRow[], heldTurnIds: string[]): TurnRow[] {
    return turns.filter((turn) => turn.details.snapshotRequests.length === 0 && !heldTurnIds.includes(turn.turn_id));
  }

  private unheldRunningTurns(hostId: string, heldTurnIds: string[]): string[] {
    return this.unheldTurns(this.inFlightOn(hostId), heldTurnIds)
      .filter((turn) => turn.state === "Running")
      .map((turn) => turn.turn_id);
  }

  private judgeHeldTurns(
    hostId: string,
    heldTurnIds: string[],
    heldSessionIds: string[],
  ): { dropped: string[]; waiting: number[] } {
    const turns = this.inFlightOn(hostId);
    const reportedAt = requestSignedAt();
    for (const turn of turns) {
      if (heldTurnIds.includes(turn.turn_id)) this.records.updateTurn(turn.turn_id, { unheldHeartbeats: 0 });
    }
    const dropped: string[] = [];
    const waiting: number[] = [];
    for (const turn of this.unheldTurns(turns, heldTurnIds)) {
      const { readyAt, unheldHeartbeats } = this.records.presentTurn(turn.turn_id);
      if (turn.state === "Running") {
        if (reportedAt === undefined || (reportedAt > readyAt && unheldHeartbeats === 1)) dropped.push(turn.turn_id);
        else if (reportedAt > readyAt) this.records.updateTurn(turn.turn_id, { unheldHeartbeats: 1 });
      } else if (unheldHeartbeats === 1) {
        const warm = this.boxTurnBefore(turn) && heldSessionIds.includes(turn.session_id);
        const requeued = this.requeue(turn.turn_id, turn, warm ? "Idle" : "Stopped");
        if (requeued && !warm) waiting.push(this.records.presentSession(turn.session_id).boxDiskMib);
      } else if (turn.offer_sent === 1) this.records.updateTurn(turn.turn_id, { unheldHeartbeats: 1 });
    }
    return { dropped, waiting };
  }

  private boxTurnBefore(turn: TurnRow): boolean {
    for (const earlier of this.records.newestFirst(this.records.presentSession(turn.session_id), turn.turn_id)) {
      if (earlier.boxId === turn.box_id) return true;
      if (reachedHost(earlier)) return false;
    }
    return false;
  }

  private async dropTurns(tenantId: string, hostId: string, turnIds: string[], now: number): Promise<void> {
    if (turnIds.length === 0) return;
    const host = await this.hostName(tenantId, hostId);
    for (const turnId of turnIds)
      await this.failTurn(
        tenantId,
        turnId,
        "HostDropped",
        `host ${host} reported the turns it holds and this turn was not among them, so its work since the last snapshot is gone; send the turn again`,
        iso(now),
      );
  }

  protected async hostHello(
    tenantId: string,
    hostId: string,
    report: HostReport,
    heldTurnIds: string[],
  ): Promise<void> {
    await this.adoptOrdersOut(hostId);
    const welcoming = report.channelProtocol >= HOLDS_CHANNEL_PROTOCOL;
    this.refusedTurns.delete(hostId);
    const { dropped, holds } = this.records.transaction(() => {
      const heard = this.hostHeadroom(hostId);
      const becamePresent = this.becamePresent(heard);
      if (becamePresent) this.appendEvent({ event: "HostOnline", hostId }, report.now);
      const before = becamePresent ? undefined : heard;
      this.reportHost(hostId, report);
      this.reportDiskFree(hostId, report.diskFree);
      if (before !== undefined) this.headroomChanged(hostId, before);
      if (becamePresent) this.releaseRoom(hostId, "NoHostAvailable");
      clearSupersededFailure(this.ctx.storage, hostId);
      if (welcoming) {
        const { hostWelcomes } = tenantSchema;
        durableDb(this.ctx.storage, tenantSchema).insert(hostWelcomes).values({ hostId }).onConflictDoNothing().run();
      } else {
        this.welcomeBeat(hostId);
      }
      return {
        dropped: welcoming ? [] : this.unheldRunningTurns(hostId, heldTurnIds),
        holds: welcoming ? this.holdsOn(hostId) : null,
      };
    });
    if (holds !== null && !this.signsRequests(hostId)) {
      await this.channel(hostId).welcome(holds, await this.welcomeOrders(hostId, holds));
      await this.pushSteersOn(hostId);
    }

    const sent = this.inFlightOn(hostId).filter(
      (turn) =>
        turn.state === "Offered" &&
        turn.offer_sent === 1 &&
        this.records.presentSession(turn.session_id).harness === "Antigravity",
    );
    if (sent.length > 0 && !(await this.antigravityHost(hostId))) {
      const detail = `host ${hostId} cannot run Antigravity on its current connection; update the supervisor and send the turn again`;
      for (const { turn_id } of sent) {
        const turn = this.turnRow(turn_id);
        if (turn?.state === "Offered" && turn.host_id === hostId && turn.offer_sent === 1)
          await this.failTurn(tenantId, turn_id, "HostUpdating", detail, iso(report.now));
      }
    }
    const unnamed = this.inFlightOn(hostId).filter(
      (turn) =>
        turn.state === "Offered" &&
        turn.offer_sent === 1 &&
        turn.model_source === "Harness" &&
        !heldTurnIds.includes(turn.turn_id),
    );
    if (unnamed.length > 0 && !(await this.unnamedModelHost(hostId))) {
      for (const turn of unnamed) this.requeue(turn.turn_id, turn, this.boxUnborn(turn) ? "Stopped" : "Idle");
    }
    await this.dropTurns(tenantId, hostId, dropped, report.now);
    await this.endLostTurns(tenantId, hostId);
    await this.offerHeld(tenantId, null);
  }

  private boxlessRunningTurns(turnIds: string[], heldSessionIds: string[]): Set<string> {
    const boxless = this.records
      .turns(turnIds)
      .filter((turn) => turn.state === "Running" && !heldSessionIds.includes(turn.sessionId));
    return new Set(boxless.map((turn) => turn.turnId));
  }

  private holdsOn(hostId: string): BoxHold[] {
    const budgetMs = settingsOf(this.env).turnTotalBudgetSeconds * 1000;
    return this.records
      .openSessions(hostId)
      .filter((session) => UNKNOWN_SESSION_STATES.includes(session.state))
      .map((session) => {
        const { sessionId, boxId } = session;
        const latest = this.lastRanTurn(sessionId);
        const hold: BoxHold = {
          sessionId,
          boxId,
          boxRetention: "Warm",
          idleSeconds: this.resolvedLifecycle(session.personaId).idleSeconds,
          snapshotCurrent: latest === null || snapshotHeld(session, latest),
        };
        const held = this.records
          .openTurns(session)
          .findLast((turn) => turn.boxId === boxId && (turn.state === "Running" || turn.details.cancelRequested));
        if (held === undefined) return hold;
        const deadline = iso(this.budgetStart(this.turnOf(held)) + budgetMs);
        return { ...hold, turn: { turnId: held.turnId, deadline, cancelPending: held.details.cancelRequested } };
      });
  }

  private welcomeBeat(hostId: string): boolean {
    const { hostWelcomes } = tenantSchema;
    const row = durableDb(this.ctx.storage, tenantSchema)
      .delete(hostWelcomes)
      .where(eq(hostWelcomes.hostId, hostId))
      .returning({ hostId: hostWelcomes.hostId })
      .get();
    return row !== undefined;
  }

  private welcomeOrders(hostId: string, holds: BoxHold[]): Promise<BoxOrder[]> {
    const { boxDiscards } = tenantSchema;
    const discards = durableDb(this.ctx.storage, tenantSchema)
      .select({ sessionId: boxDiscards.sessionId, boxId: boxDiscards.boxId })
      .from(boxDiscards)
      .where(eq(boxDiscards.hostId, hostId))
      .all();
    const orders: (BoxOrder | Promise<BoxOrder>)[] = discards.map((discard) => ({ type: "BoxDiscard", ...discard }));
    for (const { sessionId, boxId } of holds) {
      const requests = this.boxSnapshotRequests(sessionId, boxId);
      for (const request of requests) orders.push(this.snapshotOrder(request, request.createdAt));

      const session = this.records.presentSession(sessionId);
      for (const { turnId } of this.openCancels(session, hostId, boxId)) orders.push({ type: "TurnCancel", turnId });

      if (session.state !== "Stopping") continue;
      const latest = this.lastRanTurn(sessionId);
      if (latest !== null) {
        const order = this.snapshotOrTeardown(sessionId, boxId, latest);
        if (order !== null && order !== "Snapshot") orders.push(order);
      }
    }
    return Promise.all(orders);
  }

  protected async standingOf(hostId: string): Promise<{ holds: BoxHold[]; orders: BoxOrder[] }> {
    const holds = this.holdsOn(hostId);
    const orders = await this.welcomeOrders(hostId, holds);
    return {
      holds: holdsAt(holds, SIGNED_CHANNEL_PROTOCOL),
      orders: orders.filter(({ type }) => type !== "TurnCancel"),
    };
  }

  protected async snapshotAskedOf(turnId: string): Promise<BoxOrder | undefined> {
    const turn = this.records.turn(turnId);
    if (turn === null) return undefined;
    const requests = this.openRequests(this.records.presentSession(turn.sessionId));
    const request = requests.find((each) => each.turnId === turnId);
    return request === undefined ? undefined : this.snapshotOrder(request, request.createdAt);
  }

  protected async misaskedTurns(
    hostId: string,
    { sessionId, waiting }: TurnReady,
  ): Promise<{ ofOthers: string[]; elsewhere: string[] }> {
    const turnIds = waiting.map(({ turnId }) => turnId);
    await this.line.stored(turnIds);
    const differs = (found: string | undefined, named: string): boolean => found !== undefined && found !== named;
    const sessionOf = (turnId: string) => this.queuedOwner(turnId) ?? this.records.turn(turnId)?.sessionId;
    const placeOf = (turnId: string) => this.line.turn(turnId)?.hostId ?? this.records.turn(turnId)?.hostId;
    return {
      ofOthers: turnIds.filter((turnId) => differs(sessionOf(turnId), sessionId)),
      elsewhere: turnIds.filter((turnId) => differs(placeOf(turnId), hostId)),
    };
  }

  private async loseBoxes(tenantId: string, hostId: string, turnIds: string[], now: number): Promise<void> {
    if (turnIds.length === 0) return;
    const host = await this.hostName(tenantId, hostId);
    for (const turnId of turnIds)
      await this.failTurn(
        tenantId,
        turnId,
        "BoxLost",
        `host ${host} reconnected without the box of this turn, so the box and its work since the last snapshot are gone; send the turn again`,
        iso(now),
        "Stopped",
      );
  }

  protected wakeDisk(tenantId: string, hostId: string): number | undefined {
    const { queuedStarts } = tenantSchema;
    const queued = durableDb(this.ctx.storage, tenantSchema)
      .select({ boxDiskMib: queuedStarts.boxDiskMib })
      .from(queuedStarts)
      .where(isNull(queuedStarts.failedAt))
      .all();
    const stopped = this.waitingSessions(null).filter(
      (session) => session.state === "Stopped" && this.inFlightOf(session).some((turn) => turn.offer_sent === 0),
    );
    const allowances = [...queued, ...stopped].map(({ boxDiskMib }) => Math.min(boxDiskMib, DISK_ALLOWANCE_MIB));
    if (allowances.length === 0) return undefined;
    const [usage] = this.hostUsageWithout(tenantId, null, hostId);
    if (usage === undefined) return undefined;
    const headroom = diskHeadroomMib(usage);
    if (headroom === undefined) return undefined;
    const short = allowances.filter((allowance) => allowance > headroom);
    return short.length === 0 ? undefined : diskWakeMib(usage, Math.min(...short));
  }

  private async wakeDiskShort(tenantId: string, boxDiskMib: number[]): Promise<void> {
    if (boxDiskMib.length === 0) return;
    const short = this.listHostUsage(tenantId).filter((usage) =>
      boxDiskMib.some((box) => diskWakeMib(usage, box) !== undefined),
    );
    await Promise.all(short.map((usage) => this.host(usage.hostId).raiseWake()));
  }

  private async wakeHosts(tenantId: string): Promise<void> {
    await Promise.all(this.listHostUsage(tenantId).map(({ hostId }) => this.host(hostId).raiseWake()));
  }

  protected async hostHeartbeat(
    tenantId: string,
    hostId: string,
    report: HostReport,
    reportedHealth: HostReportedHealth,
    beat: {
      reportedHealthDetail?: string;
      heldTurnIds: string[];
      heldSessionIds: string[];
      heldClaudeSetupIds: string[];
    },
  ): Promise<void> {
    const { heldTurnIds, heldSessionIds, reportedHealthDetail } = beat;
    const { hostReports } = tenantSchema;
    const { now, usage } = report;
    const values = {
      memoryBudgetMib: query`${usage.memoryBudgetMib ?? null}`,
      memoryHeldMib: query`${usage.memoryHeldMib ?? null}`,
      memoryAvailableMib: usage.memoryAvailableMib,
      diskBudgetMib: query`${usage.diskBudgetMib ?? null}`,
      diskHeldMib: usage.diskHeldMib,
      loadAverage: usage.loadAverage,
      reportedHealth,
      details: JSON.stringify({ reportedHealthDetail }),
      heardAt: now,
      present: 1,
      suspendedDiskMib: usage.suspendedDiskMib ?? 0,
    };
    const { dropped: unheld, waiting } = this.records.transaction(() => {
      const before = this.hostHeadroom(hostId);
      const updated = durableDb(this.ctx.storage, tenantSchema)
        .update(hostReports)
        .set(values)
        .where(
          and(
            eq(hostReports.hostId, hostId),
            or(
              eq(hostReports.present, 0),
              gte(hostReports.channelProtocol, SIGNED_CHANNEL_PROTOCOL),
              ne(hostReports.memoryBudgetMib, values.memoryBudgetMib),
              ne(hostReports.memoryHeldMib, values.memoryHeldMib),
              ne(hostReports.memoryAvailableMib, values.memoryAvailableMib),
              ne(hostReports.diskBudgetMib, values.diskBudgetMib),
              ne(hostReports.diskHeldMib, values.diskHeldMib),
              ne(hostReports.loadAverage, values.loadAverage),
              ne(hostReports.reportedHealth, reportedHealth),
              ne(hostReports.details, values.details),
              ne(hostReports.suspendedDiskMib, values.suspendedDiskMib),
            ),
          ),
        )
        .returning({ hostId: hostReports.hostId })
        .get();
      const diskWritten =
        before?.channel_protocol === report.channelProtocol ? this.reportDiskFree(hostId, report.diskFree) : 0;
      if (before !== undefined && (updated !== undefined || diskWritten > 0)) this.headroomChanged(hostId, before);
      if (before !== undefined) this.recordHeldBoxes(hostId, [...heldSessionIds, ...beat.heldClaudeSetupIds]);
      return this.judgeHeldTurns(hostId, [...heldTurnIds, ...this.dispatchingOffers.keys()], heldSessionIds);
    });
    await this.wakeDiskShort(tenantId, waiting);
    const orders = unheld.length === 0 ? [] : await this.ordersOut(hostId);
    for (const order of orders) if (!heldSessionIds.includes(order.sessionId)) this.adopt(order);
    const dropped = unheld.filter((turnId) => !orders.some((order) => order.turnId === turnId));
    const boxless =
      this.welcomeBeat(hostId) || this.signsRequests(hostId)
        ? this.boxlessRunningTurns(dropped, heldSessionIds)
        : new Set<string>();
    await this.loseBoxes(tenantId, hostId, [...boxless], report.now);
    await this.dropTurns(
      tenantId,
      hostId,
      dropped.filter((turnId) => !boxless.has(turnId)),
      report.now,
    );
    await this.reconcileHeldSessions(tenantId, hostId, heldSessionIds, report.now);
    await this.relievePressure(tenantId, hostId, report.now);
    await this.offerHeld(tenantId, null);
  }

  private recordHeldBoxes(hostId: string, holderIds: string[]): void {
    const { hostHeldBoxes } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const stored = db
      .select({ holderId: hostHeldBoxes.holderId })
      .from(hostHeldBoxes)
      .where(eq(hostHeldBoxes.hostId, hostId))
      .all()
      .map(({ holderId }) => holderId);
    const freed = stored.filter((holderId) => !holderIds.includes(holderId));
    if (freed.length > 0) {
      db.delete(hostHeldBoxes)
        .where(and(eq(hostHeldBoxes.hostId, hostId), inJsonList(hostHeldBoxes.holderId, freed)))
        .run();
      this.releaseRoom(hostId, "PoolExhausted");
    }
    for (const holderId of new Set(holderIds)) {
      if (!stored.includes(holderId)) db.insert(hostHeldBoxes).values({ hostId, holderId }).run();
    }
  }

  private forgetHeldBox(hostId: string, sessionId: string): void {
    const { hostHeldBoxes } = tenantSchema;
    durableDb(this.ctx.storage, tenantSchema)
      .delete(hostHeldBoxes)
      .where(and(eq(hostHeldBoxes.hostId, hostId), eq(hostHeldBoxes.holderId, sessionId)))
      .run();
  }

  private async reconcileHeldSessions(
    tenantId: string,
    hostId: string,
    heldSessionIds: string[],
    now: number,
  ): Promise<void> {
    const open = this.records.openSessions(hostId);
    const signs = this.signsRequests(hostId);
    const onHost = open.filter(
      (session) => !heldSessionIds.includes(session.sessionId) && !(signs && this.openRequests(session).length > 0),
    );
    this.records.transaction(() => {
      for (const session of onHost) {
        const kept = session.details.suspendedBox !== undefined;
        const idle = session.state === "Idle";
        if (!kept && (idle || (session.state === "Stopping" && this.openRequests(session).length === 0)))
          this.setSessionState(session.sessionId, "Stopped", now);
      }
    });
    const requests = onHost.flatMap((session) => this.openRequests(session));
    await this.releaseUnneededBoxes(hostId, open, heldSessionIds);
    if (requests.length > 0) {
      const host = await this.hostName(tenantId, hostId);
      const detail = `host ${host} reported the boxes it holds and the box of this snapshot was not among them, so the snapshot is gone`;
      await this.snapshotsGone(tenantId, requests, detail, "Idle", now);
    }
    await this.offerRoomed(tenantId, hostId, "Release");
    await this.offerRoomedSetup(tenantId, hostId, "Fail");
  }

  private async releaseUnneededBoxes(hostId: string, open: SessionRecord[], heldSessionIds: string[]): Promise<void> {
    const held = open.filter(({ sessionId }) => heldSessionIds.includes(sessionId));
    const closed = heldSessionIds.filter((sessionId) => !held.some((session) => session.sessionId === sessionId));
    const unneeded = [...held, ...this.records.sessions(closed)].filter(
      ({ hostId: on, state }) => on === hostId && (state === "Stopped" || state === "Archived"),
    );
    for (const { sessionId, boxId } of unneeded) await this.host(hostId).send({ type: "BoxDiscard", sessionId, boxId });
  }

  protected async hostGone(tenantId: string, hostId: string, heardAt: number): Promise<void> {
    this.drainsTouched.add(hostId);
    const { hostReports } = tenantSchema;
    durableDb(this.ctx.storage, tenantSchema)
      .update(hostReports)
      .set({ present: 0, heardAt: query`MAX(${hostReports.heardAt}, ${heardAt})` })
      .where(
        and(
          eq(hostReports.hostId, hostId),
          eq(hostReports.present, 1),
          lt(hostReports.channelProtocol, SIGNED_CHANNEL_PROTOCOL),
        ),
      )
      .run();
    await this.offerHeld(
      tenantId,
      this.records.openSessions(hostId).map(({ sessionId }) => sessionId),
    );
  }

  protected async revokeHost(
    tenantId: string,
    hostId: string,
    host: string,
    drainUntil: number,
    alreadyRevoked: boolean,
    now: number,
  ): Promise<void> {
    const { hostDrains } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const draining = db
      .select({ hostId: hostDrains.hostId })
      .from(hostDrains)
      .where(eq(hostDrains.hostId, hostId))
      .get();
    const gone = alreadyRevoked && draining === undefined;
    const record = (): void => {
      db.insert(hostDrains)
        .values({
          hostId,
          hostName: host,
          revokeAt: gone ? now : drainUntil,
          settlesAs: gone ? "Failed" : "Stopped",
        })
        .onConflictDoUpdate({
          target: hostDrains.hostId,
          set: { revokeAt: query`MIN(${hostDrains.revokeAt}, excluded.revoke_at)` },
        })
        .run();
      this.noteDrain(hostId);
    };
    const marked = alreadyRevoked ? Promise.resolve() : markHostRevoked(this.env.DB, tenantId, hostId, now);
    const recorded = marked.then(record);
    this.revoking.set(hostId, recorded);
    await recorded.finally(() => this.revoking.delete(hostId));
    await this.armAlarm();
    const lined = `host ${host} was revoked while the turn waited in its line, so the turn never ran; send it again`;
    this.endLine(this.line.on(hostId), "HostRevoked", lined, now);
    await this.tellHosts();
    if (!gone) await this.moveDrained(tenantId, hostId, now);
    if (gone || this.drainDue(hostId, now)) return this.finishRevoke(tenantId, hostId, now);
  }

  protected finishesUntil(hostId: string): number {
    const { hostDrains } = tenantSchema;
    const drain = durableDb(this.ctx.storage, tenantSchema)
      .select({ revokeAt: hostDrains.revokeAt })
      .from(hostDrains)
      .where(eq(hostDrains.hostId, hostId))
      .get();
    return drain?.revokeAt ?? 0;
  }

  private touchDrain(sessionId: string): void {
    const { hostDrains } = tenantSchema;
    const { hostId } = this.records.presentSession(sessionId);
    const draining = durableDb(this.ctx.storage, tenantSchema)
      .select({ hostId: hostDrains.hostId })
      .from(hostDrains)
      .where(eq(hostDrains.hostId, hostId))
      .get();
    if (draining !== undefined) this.drainsTouched.add(hostId);
  }

  protected async advanceDrains(tenantId: string, now: number): Promise<void> {
    if (this.drainsTouched.size === 0) return;
    const touched = [...this.drainsTouched];
    const { hostDrains } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const draining = db
      .select({ hostId: hostDrains.hostId })
      .from(hostDrains)
      .where(inJsonList(hostDrains.hostId, touched))
      .all();
    let due = false;
    for (const { hostId } of draining) {
      await this.moveDrained(tenantId, hostId, now);
      if (!this.drainDue(hostId, now)) continue;
      db.update(hostDrains)
        .set({ revokeAt: now })
        .where(and(eq(hostDrains.hostId, hostId), gt(hostDrains.revokeAt, now)))
        .run();
      this.noteDrain(hostId);
      due = true;
    }
    for (const hostId of touched) this.drainsTouched.delete(hostId);
    if (due) await this.armAlarm();
  }

  protected noteDrain(hostId: string): void {
    const { hostDrains } = tenantSchema;
    if (!this.work.takesFrom(hostId)) return;
    const drain = durableDb(this.ctx.storage, tenantSchema)
      .select({ revokeAt: hostDrains.revokeAt })
      .from(hostDrains)
      .where(eq(hostDrains.hostId, hostId))
      .get();
    if (drain !== undefined) this.clock.scheduleAt({ type: "HostDrainDue", hostId }, drain.revokeAt);
  }

  protected async revokeDue(tenantId: string, now: number, only?: string): Promise<void> {
    const { hostDrains } = tenantSchema;
    const due = durableDb(this.ctx.storage, tenantSchema)
      .select({ hostId: hostDrains.hostId })
      .from(hostDrains)
      .where(and(lte(hostDrains.revokeAt, now), only === undefined ? undefined : eq(hostDrains.hostId, only)))
      .all()
      .filter(({ hostId }) => this.work.takesFrom(hostId) === (only !== undefined));
    for (const { hostId } of due) await this.finishRevoke(tenantId, hostId, now);
  }

  private dispatchedTurn(session: SessionRecord): TurnRow | undefined {
    return this.inFlightOf(session).find((turn) => turn.offer_sent === 1);
  }

  protected hostPresent(hostId: string): boolean {
    const { hostReports } = tenantSchema;
    return (
      durableDb(this.ctx.storage, tenantSchema)
        .select({ hostId: hostReports.hostId })
        .from(hostReports)
        .where(and(eq(hostReports.hostId, hostId), eq(online(), 1)))
        .get() !== undefined
    );
  }

  private drainDue(hostId: string, now: number): boolean {
    const { hostDrains } = tenantSchema;
    const drain = durableDb(this.ctx.storage, tenantSchema)
      .select({ revokeAt: hostDrains.revokeAt })
      .from(hostDrains)
      .where(eq(hostDrains.hostId, hostId))
      .get();
    if (drain === undefined) return false;
    if (drain.revokeAt <= now || !this.hostPresent(hostId)) return true;
    return !this.records
      .openSessions(hostId)
      .some(
        (session) =>
          ON_HOST.includes(session.state) &&
          (session.state === "Stopping" ||
            this.openRequests(session).length > 0 ||
            this.inFlightOf(session).some((turn) => turn.state === "Running")),
      );
  }

  private async moveDrained(tenantId: string, hostId: string, now: number): Promise<void> {
    if (!this.hostPresent(hostId)) return;
    const { idle, suspended } = this.records.transaction(() => {
      const drained = this.records
        .openSessions(hostId)
        .filter((session) => this.openRequests(session).length === 0 && this.dispatchedTurn(session) === undefined);
      const suspended = drained.filter((session) => session.state === "Suspended").map(({ sessionId }) => sessionId);
      const idle = drained.filter((session) => session.state === "Idle").map(toSessionRow);
      for (const sessionId of suspended) {
        this.releaseDisk(sessionId);
        this.setSessionState(sessionId, "Stopped", now);
      }
      for (const session of idle) this.setSessionState(session.session_id, "Stopping", now);
      return { idle, suspended };
    });
    for (const session of idle) await this.stopBox(tenantId, session);
    if (suspended.length > 0) await this.offerHeld(tenantId, suspended);
  }

  private releaseDisk(sessionId: string): void {
    this.records.updateSession(sessionId, { retainedDiskBytes: 0, details: { suspendedBox: undefined } });
  }

  private recordSessionFailure(sessionId: string, reason: TurnFailureReason, detail: string): void {
    const { failure } = this.records.presentSession(sessionId).details;
    this.records.updateSession(sessionId, { details: { failure: failure ?? { reason, detail } } });
  }

  private sessionFailure(sessionId: string): { reason: TurnFailureReason; detail: string } {
    const failure = this.records.session(sessionId)?.details.failure ?? this.queuedFailure(sessionId);
    if (failure === undefined) throw new Error(`session ${sessionId} reads Failed with no recorded failure`);
    return failure;
  }

  private queuedFailure(sessionId: string): { reason: TurnFailureReason; detail: string } | undefined {
    const { queuedStarts } = tenantSchema;
    return durableDb(this.ctx.storage, tenantSchema)
      .select({
        reason: query<TurnFailureReason>`${queuedStarts.failureReason}`,
        detail: query<string>`${queuedStarts.failureDetail}`,
      })
      .from(queuedStarts)
      .where(and(eq(queuedStarts.sessionId, sessionId), isNotNull(queuedStarts.failedAt)))
      .get();
  }

  private async finishRevoke(tenantId: string, hostId: string, now: number): Promise<void> {
    const { hostDrains } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const drain = db.select().from(hostDrains).where(eq(hostDrains.hostId, hostId)).get();
    if (drain === undefined) return;
    await this.channel(hostId).revoke("the tenant revoked this host");
    await this.adoptOrdersOut(hostId);
    const host = drain.hostName;
    const turnDetail = `host ${host} was revoked before this turn finished, so the session failed; start a new session to go on`;
    const sessionDetail = `host ${host} was revoked before the session moved off it with its work stored in a snapshot; start a new session to go on`;
    const heldDetail = `host ${host} was revoked before the session moved off it, so the session failed and this turn never ran; start a new session to go on`;
    const snapshotDetail = `host ${host} was revoked before it answered the snapshot`;
    const { hostReports } = tenantSchema;
    const settlesAs = drain.settlesAs === "Failed" ? "Failed" : "Stopped";
    const { inFlight, waiting } = this.records.transaction(() => {
      db.delete(hostReports).where(eq(hostReports.hostId, hostId)).run();
      forgetSupervisorUpdates(this.ctx.storage, hostId);

      const sessions = this.records.openSessions(hostId);
      const waiting: number[] = [];
      const ended: { sessionId: string; state: "Stopped" | "Failed" }[] = [];
      const inFlight: { turnId: string; unanswered: boolean }[] = [];
      for (const session of sessions) {
        const { sessionId } = session;
        const offered = this.inFlightOf(session).filter((turn) => turn.state === "Offered" && turn.offer_sent === 1);
        for (const { turn_id: turnId } of offered) {
          waiting.push(session.boxDiskMib);
          this.records.updateTurn(turnId, { phase: "Waiting", unheldHeartbeats: 0, updatedAt: now });
        }
        const requests = this.openRequests(session);
        const dispatched = this.dispatchedTurn(session);
        if (ON_HOST.includes(session.state) && dispatched === undefined) {
          const state = requests.length > 0 || this.unstoredWork(session) ? "Failed" : settlesAs;
          this.records.updateSession(sessionId, { state, updatedAt: now });
          ended.push({ sessionId, state });
        }
        for (const request of requests) this.writeSnapshotFailure(request, "NotAnswered", snapshotDetail, iso(now));
        if (dispatched !== undefined)
          inFlight.push({
            turnId: dispatched.turn_id,
            unanswered: requests.some((request) => request.turnId === dispatched.turn_id),
          });
        if (session.details.suspendedBox !== undefined) this.releaseDisk(sessionId);
      }
      for (const { sessionId, state } of ended) {
        if (state === "Failed") {
          this.recordSessionFailure(sessionId, "HostRevoked", sessionDetail);
          for (const { turn_id } of this.inFlightTurns(sessionId))
            this.cancelWaiting(sessionId, turn_id, "HostRevoked", heldDetail, now);
        }
        this.sessionEntered(sessionId, state, now);
      }
      return { inFlight, waiting };
    });
    await this.wakeDiskShort(tenantId, waiting);
    for (const { turnId, unanswered } of inFlight) {
      const reason = unanswered ? "SnapshotNotStored" : "HostRevoked";
      const detail = unanswered ? `${snapshotDetail}, so the session failed; start a new session to go on` : turnDetail;
      await this.failTurn(tenantId, turnId, reason, detail, iso(now), "Failed");
    }
    db.delete(hostDrains).where(eq(hostDrains.hostId, hostId)).run();
    if (this.work.takesFrom(hostId)) this.clock.cancel({ type: "HostDrainDue", hostId });
    await this.offerHeld(tenantId, null);
  }

  private unstoredWork(session: SessionRecord): boolean {
    const latest = this.lastRanTurn(session.sessionId);
    return latest !== null && !snapshotHeld(session, latest);
  }

  protected runningTurnsByHost(): RunningTurns[] {
    const running = new Map<string, number>();
    for (const session of this.records.openSessions()) {
      if (session.state === "Stopped") continue;
      for (const hostId of new Set(this.inFlightOf(session).map((turn) => turn.host_id)))
        running.set(hostId, (running.get(hostId) ?? 0) + 1);
    }
    return [...running].map(([hostId, runningTurns]) => ({ hostId, runningTurns }));
  }

  protected heldBoxes(sessionId: string | null = null): HeldBox[] {
    return this.selectHeldBoxes(sessionId, null);
  }

  private oldestIdleBox(hostId: string): HeldBox | undefined {
    const [oldest] = this.selectHeldBoxes(null, hostId);
    return oldest;
  }

  private selectHeldBoxes(sessionId: string | null, idleOn: string | null): HeldBox[] {
    const sessions =
      sessionId === null ? this.records.openSessions(idleOn ?? undefined) : this.records.sessions([sessionId]);
    return sessions
      .filter(({ state }) => state === "Idle" || state === "Stopping")
      .map((session) => {
        const kept = keptBox(session);
        return {
          sessionId: session.sessionId,
          hostId: session.hostId,
          boxMemoryMib: kept === null ? session.boxMemoryMib : 0,
          boxDiskMib: kept === null ? session.boxDiskMib : Math.ceil(kept.bytes / MIB),
          evictable: session.state === "Idle" && this.inFlightOf(session).length === 0 && !evictionFailed(session),
          stopping: session.state === "Stopping",
          retained: kept !== null,
          lastTurnEndedAt: session.lastTurnAt,
        };
      })
      .filter(({ evictable }) => idleOn === null || evictable)
      .sort((a, b) => a.lastTurnEndedAt - b.lastTurnEndedAt || (a.sessionId < b.sessionId ? -1 : 1));
  }

  protected retainedDisks(earliestOn: string | null = null): HeldBox[] {
    return this.records
      .openSessions(earliestOn ?? undefined)
      .flatMap((session) => {
        const kept = session.state === "Suspended" && !stopFailed(session) ? keptBox(session) : null;
        if (kept === null) return [];
        return {
          sessionId: session.sessionId,
          hostId: session.hostId,
          boxMemoryMib: 0,
          boxDiskMib: Math.ceil(kept.bytes / MIB),
          evictable: true,
          stopping: false,
          retained: true,
          lastTurnEndedAt: kept.retainedAt,
        };
      })
      .sort((a, b) => a.lastTurnEndedAt - b.lastTurnEndedAt || (a.sessionId < b.sessionId ? -1 : 1));
  }

  protected async hostRecords(tenantId: string, harness?: string): Promise<FleetHost[]> {
    const reports = this.listHostUsage(tenantId);
    const hosts = withReportedHealth(await listHosts(this.env, tenantId), reports);
    return this.harnessHosts(harness, hosts, reports);
  }

  private harnessHosts(harness: string | undefined, hosts: FleetHost[], reports: ReportedHostUsage[]): FleetHost[] {
    if (harness !== "Antigravity") return hosts;
    const channels = new Set(
      reports
        .filter(({ channelProtocol }) => channelProtocol >= ANTIGRAVITY_CHANNEL_PROTOCOL)
        .map(({ hostId }) => hostId),
    );
    return hosts.filter(({ hostId, antigravityGuest }) => antigravityGuest && channels.has(hostId));
  }

  private takingHosts(runs: RunModel, hosts: FleetHost[], reports: ReportedHostUsage[]): FleetHost[] {
    if (runs.model_source !== "Harness") return hosts;
    return hosts.filter(
      ({ hostId, unnamedModelGuest }) =>
        unnamedModelGuest &&
        reports.some((report) => report.hostId === hostId && report.channelProtocol >= UNNAMED_MODEL_CHANNEL_PROTOCOL),
    );
  }

  private async unnamedModelHost(hostId: string): Promise<boolean> {
    return (
      (this.hostHeadroom(hostId)?.channel_protocol ?? 0) >= UNNAMED_MODEL_CHANNEL_PROTOCOL &&
      takesUnnamedModelGuest(this.env.DB, hostId)
    );
  }

  protected async antigravityHost(hostId: string): Promise<boolean> {
    return (
      (this.hostHeadroom(hostId)?.channel_protocol ?? 0) >= ANTIGRAVITY_CHANNEL_PROTOCOL &&
      supportsAntigravityGuest(this.env.DB, hostId)
    );
  }

  protected listHostUsage(tenantId: string): ReportedHostUsage[] {
    return this.hostUsageWithout(tenantId, null, null);
  }

  protected readHostUsage(tenantId: string, hostIds: readonly string[]): ReportedHostUsage[] {
    const { hostReports } = tenantSchema;
    const now = Date.now();
    return this.hostUsageRows(null, hostIds, {
      where: undefined,
      orderBy: [asc(hostReports.createdAt), asc(hostReports.hostId)],
      limit: -1,
    }).map((row) => this.toHostUsage(tenantId, row, now));
  }

  protected pageHostUsage({
    tenantId,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
  }: TenantInput<"listHostUsage">): TenantResult<"listHostUsage"> {
    const { hostReports } = tenantSchema;
    const key = orderedBy(order, HOST_USAGE_ORDER);
    const page = keyset(order, hostReports[key], hostReports.hostId, after);
    const rows = this.hostUsageRows(null, null, {
      where: and(searched(search, hostReports.hostId), page.where),
      orderBy: page.orderBy,
      limit: limit + 1,
    });
    const now = Date.now();
    const { items, nextCursor } = pageOf(
      rows,
      limit,
      order,
      (row) => ({ id: row.hostId, key: row[key] }),
      (row) => this.toHostUsage(tenantId, row, now),
    );
    return { usage: items, nextCursor };
  }

  protected underPressure(hostId: string): boolean {
    const heard = this.hostHeadroom(hostId);
    return heard !== undefined && pressureOn(heard) !== null;
  }

  private hostUsageWithout(tenantId: string, sessionId: string | null, hostId: string | null): ReportedHostUsage[] {
    const now = Date.now();
    return this.hostUsageRows(sessionId, hostId === null ? null : [hostId], null).map((row) =>
      this.toHostUsage(tenantId, row, now),
    );
  }

  private toHostUsage(
    tenantId: string,
    row: ReturnType<TenantSessions["hostUsageRows"]>[number],
    now: number,
  ): ReportedHostUsage {
    const absentBefore = now - presenceGraceMs(settingsOf(this.env)) - 1;
    return {
      hostId: row.hostId,
      tenantId,
      boxCapacity: row.boxCapacity,
      boxesRunning: row.boxesRunning,
      boxesWarm: row.boxesWarm,
      loadAverage: row.loadAverage,
      memoryAvailableMib: row.memoryAvailableMib,
      diskBudgetMib: row.diskBudgetMib,
      diskHeldMib:
        Math.max(row.diskHeldMib - row.unreportedDiskMib, row.boxesDiskMib) +
        Math.max(row.suspendedDiskMib, row.retainedDiskMib),
      diskAllowanceHeldMib: row.boxesDiskAllowanceMib,
      memoryBudgetMib: row.memoryBudgetMib,
      memoryHeldMib: Math.max(row.memoryHeldMib - row.unreportedMemoryMib, row.boxesMemoryMib),
      diskFree: storedDiskFree(row),
      reportedHealth: row.reportedHealth,
      ...(row.reportedHealthDetail === null ? {} : { reportedHealthDetail: row.reportedHealthDetail }),
      channelProtocol: row.channelProtocol,
      createdAt: row.createdAt,
      present: row.present === 1,
      updatedAt: row.present === 1 ? now : Math.min(row.heardAt, absentBefore),
    };
  }

  private hostUsageRows(sessionId: string | null, hostIds: readonly string[] | null, listing: HostUsageListing | null) {
    const { claudeSetups, claudeSetupWaits, hostDiskFree, hostHeldBoxes, hostReports } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const [onlyHost, ...others] = hostIds ?? [];
    const sessions = this.records.openSessions(others.length === 0 ? onlyHost : undefined);
    const boxes: { hostId: string; memoryMib: number; diskMib: number; running: number; warm: number }[] = sessions
      .filter((session) => {
        const live = UNKNOWN_SESSION_STATES.includes(session.state);
        return live && session.sessionId !== sessionId && keptBox(session) === null;
      })
      .map((session) => {
        const warm = session.state === "Idle" || session.state === "Stopping";
        return {
          hostId: session.hostId,
          memoryMib: session.boxMemoryMib,
          diskMib: session.boxDiskMib,
          running: Number(!warm),
          warm: Number(warm),
        };
      });
    const setups = db
      .select({
        holderId: claudeSetups.claudeSetupId,
        hostId: claudeSetups.hostId,
        memoryMib: claudeSetups.boxMemoryMib,
        diskMib: claudeSetups.boxDiskMib,
        running: query<number>`1`,
        warm: query<number>`0`,
      })
      .from(claudeSetups)
      .where(
        and(
          inArray(claudeSetups.state, ["Starting", "AwaitingCode", "Minting"]),
          notExists(
            db
              .select({ setupId: claudeSetupWaits.claudeSetupId })
              .from(claudeSetupWaits)
              .where(eq(claudeSetupWaits.claudeSetupId, claudeSetups.claudeSetupId)),
          ),
        ),
      )
      .all();
    const placed = sessions
      .filter(({ state }) => UNKNOWN_SESSION_STATES.includes(state) || state === "Suspended")
      .map(({ hostId, sessionId: holderId }) => ({ hostId, holderId }));
    const known = new Set([...placed, ...setups].map(({ hostId, holderId }) => `${hostId}/${holderId}`));
    const reported = db
      .select()
      .from(hostHeldBoxes)
      .where(hostIds === null ? undefined : inJsonList(hostHeldBoxes.hostId, hostIds))
      .all()
      .filter(({ hostId, holderId }) => holderId !== sessionId && !known.has(`${hostId}/${holderId}`))
      .map(({ hostId }) => ({ hostId, memoryMib: 0, diskMib: 0, running: 1, warm: 0 }));
    const kept = sessions.flatMap((session) => {
      const disk = session.state === "Suspended" || session.state === "Stopping" ? keptBox(session) : null;
      return disk === null ? [] : [{ ...disk, session }];
    });
    const rows = db
      .select({
        ...getTableColumns(hostReports),
        present: online(),
        reportedHealth: query<HostReportedHealth>`${hostReports.reportedHealth}`,
        reportedHealthDetail: query<string | null>`json_extract(${hostReports.details}, '$.reportedHealthDetail')`,
        disk_available_mib: hostDiskFree.diskAvailableMib,
        disk_floor_mib: hostDiskFree.diskFloorMib,
      })
      .from(hostReports)
      .leftJoin(hostDiskFree, eq(hostDiskFree.hostId, hostReports.hostId))
      .where(and(hostIds === null ? undefined : inJsonList(hostReports.hostId, hostIds), listing?.where))
      .orderBy(...(listing?.orderBy ?? [asc(hostReports.createdAt), asc(hostReports.hostId)]))
      .limit(listing?.limit ?? -1)
      .all();
    return rows.map((row) => {
      const held = [...boxes, ...setups, ...reported].filter(({ hostId }) => hostId === row.hostId);
      const disks = kept.filter(({ session }) => session.hostId === row.hostId);
      const unreported = disks.filter(({ retainedAt }) => retainedAt >= row.heardAt);
      return {
        ...row,
        boxesRunning: sumOf(held, ({ running }) => running),
        boxesWarm: sumOf(held, ({ warm }) => warm),
        boxesMemoryMib: sumOf(held, ({ memoryMib }) => memoryMib),
        boxesDiskMib: sumOf(held, ({ diskMib }) => diskMib),
        boxesDiskAllowanceMib: sumOf(held, ({ diskMib }) => Math.min(diskMib, DISK_ALLOWANCE_MIB)),
        retainedDiskMib: sumOf(disks, ({ bytes }) => Math.ceil(bytes / MIB)),
        unreportedMemoryMib: sumOf(unreported, ({ session }) => session.boxMemoryMib),
        unreportedDiskMib: sumOf(unreported, ({ session }) => session.boxDiskMib),
      };
    });
  }

  private unsnapshottedTurns(sessionId: string): string[] {
    const session = this.records.presentSession(sessionId);
    const missing: string[] = [];
    for (const turn of this.records.newestFirst(session)) {
      if (snapshotHeld(session, turn)) break;
      if (turn.state === "Completed") missing.unshift(turn.turnId);
    }
    return missing;
  }

  private openRequests(session: SessionRecord): SnapshotRequest[] {
    return this.records
      .openTurns(session)
      .filter((turn) => !layerStored(turn))
      .flatMap(({ turnId, sessionId, details }) =>
        details.snapshotRequests.map((request) => ({ ...request, sessionId, turnId })),
      );
  }

  private async ordersOut(hostId: string): Promise<SnapshotRequest[]> {
    if (this.signsRequests(hostId) || this.unheldRunningTurns(hostId, []).length === 0) return [];
    const asked = await this.channel(hostId).askedSnapshots();
    return asked.filter(
      (request) => this.records.turn(request.turnId)?.hostId === hostId && this.askedByHostOnly(request),
    );
  }

  private askedByHostOnly({ turnId, boxId, snapshotId }: SnapshotRequest): boolean {
    const turn = this.records.turn(turnId);
    if (turn?.state !== "Running" || turn.boxId !== boxId) return false;
    const { snapshots, snapshotFailures } = this.records.presentSession(turn.sessionId).details;
    return [...turn.details.snapshotRequests, ...snapshots, ...snapshotFailures].every(
      (known) => known.snapshotId !== snapshotId,
    );
  }

  private adopt(order: SnapshotRequest): void {
    if (this.askedByHostOnly(order)) this.recordSnapshotRequest(order);
  }

  private async adoptOrdersOut(hostId: string): Promise<void> {
    const orders = await this.ordersOut(hostId);
    this.records.transaction(() => {
      for (const order of orders) this.adopt(order);
    });
  }

  private async adoptOrderOf(sessionId: string): Promise<void> {
    const running = this.inFlightTurns(sessionId).find((turn) => turn.state === "Running");
    if (running === undefined) return;
    for (const order of await this.ordersOutOf(running)) this.adopt(order);
  }

  private async ordersOutOf({ turn_id: turnId, host_id: hostId, details }: TurnRow): Promise<SnapshotRequest[]> {
    if (details.snapshotRequests.length > 0) return [];
    return (await this.ordersOut(hostId)).filter((order) => order.turnId === turnId);
  }

  private settleSnapshotRequests(session: SessionRow, from: string, to: string, failedAt: string): void {
    const requests = this.openRequests(this.records.presentSession(session.session_id));
    for (const request of requests) {
      this.recordSnapshotFailure(
        request,
        "NotAnswered",
        `${from} had not answered a snapshot when the session moved to host ${to}`,
        failedAt,
      );
    }
  }

  private bootEntry(harness: string): HarnessCatalogEntry {
    const entry = defaultEntry(harness);
    if (entry === undefined) throw new Error(`the harness catalog lists no ${harness}`);
    return entry;
  }

  protected async imageAvailability(harness: string, harnessVersion: string, now: number): Promise<ImageLookup> {
    const release = await readRelease(this.env.RELEASES, now);
    if (release.kind === "Unreadable") return { kind: "ReleaseUnreadable", detail: release.detail };
    return {
      kind: "Read",
      image: { harness, harnessVersion, architectures: bootArchitectures(release, harness, harnessVersion) },
    };
  }

  private async guestImage(
    session: SessionRow,
    bootVersion: string | null,
    host: HostEntry,
    offerSeconds: number,
    fetchSeconds: number,
    now: number,
    disk: DiskImage | null,
  ): Promise<
    | { kind: "Released"; image: BootImage; disk: DiskImage; harnessVersion: string }
    | { kind: "NotReleased"; detail: string }
  > {
    const release = await readRelease(this.env.RELEASES, now);
    if (release.kind === "Unreadable") {
      return {
        kind: "NotReleased",
        detail: `the published release is unreadable: ${release.detail}; ask the operator to publish a release with the release workflow, then send the turn again`,
      };
    }
    const released = bootFor(release, session.harness, bootVersion, host.architecture);
    const wanted = bootVersion === null ? session.harness : `${session.harness} ${bootVersion}`;
    const boot = bootOnDisk(released, disk);
    if (boot === undefined) {
      const artifact = disk === null ? "guest image" : "harness layer";
      return {
        kind: "NotReleased",
        detail: `the current release carries no ${wanted} ${artifact} for ${host.architecture}, the architecture of host ${host.name}; ask the operator to publish a release that carries it, then send the turn again`,
      };
    }
    const signer = signerOf(
      this.env,
      this.env.RELEASES_BUCKET_NAME,
      this.env.RELEASES_ACCESS_KEY_ID,
      this.env.RELEASES_SECRET_ACCESS_KEY,
    );
    return {
      kind: "Released",
      image: await bootImage(signer, boot, offerSeconds + fetchSeconds, fetchSeconds, now),
      disk: boot.kind === "Layered" ? { kind: "Layered", base: boot.base } : boot,
      harnessVersion: (boot.kind === "Layered" ? boot.layer : boot.image).harnessVersion,
    };
  }

  protected startSession(tenantId: string, input: NewSession, now: number): Promise<SessionStarted<StartedSession>>;
  protected startSession(
    tenantId: string,
    input: NewSession,
    now: number,
    claim: Claim | null,
  ): Promise<SessionStarted<StartedSession> | { kind: "NotFound" }>;
  protected async startSession(
    tenantId: string,
    input: NewSession,
    now: number,
    claim: Claim | null = null,
  ): Promise<SessionStarted<StartedSession> | { kind: "NotFound" }> {
    return this.queueStart(tenantId, input, null, now, claim);
  }

  protected async startSessionFromIssue(
    tenantId: string,
    input: NewSession,
    issue: IssueOfSession,
    now: number,
  ): Promise<SessionStarted<StartedSessionFromIssue>> {
    const begun = await this.queueStart(tenantId, input, issue, now);
    if (begun.kind !== "Started") return begun;
    return {
      kind: "Started",
      started: { ...begun.started, issue: { sessionId: begun.started.session.sessionId, ...issue } },
    };
  }

  protected startedFor({ triggerId, deliveryId }: TriggerFiring): string | null {
    if (!this.records.fired({ triggerId, deliveryId })) return null;
    const { cancelledStartDeliveries: cancelled, queuedStarts } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const unplaced = db
      .select({ sessionId: queuedStarts.sessionId })
      .from(queuedStarts)
      .where(
        and(
          eq(query`json_extract(${queuedStarts.input}, '$.input.startedBy.triggerId')`, triggerId),
          eq(query`json_extract(${queuedStarts.input}, '$.input.startedBy.deliveryId')`, deliveryId),
        ),
      )
      .unionAll(
        db
          .select({ sessionId: cancelled.sessionId })
          .from(cancelled)
          .where(and(eq(cancelled.triggerId, triggerId), eq(cancelled.deliveryId, deliveryId))),
      )
      .get();
    return unplaced?.sessionId ?? this.records.startedBy({ triggerId, deliveryId });
  }

  private credentialRefusal(
    personaId: string,
    harness: string,
    runs: RunModel,
    checksModel: boolean,
    now: number,
  ): SecretSetUnionRefused | Extract<Sent, { kind: "CredentialRefused" }> | null {
    const union = this.secretUnionKeys(this.personaSecretSets(personaId));
    if (union.kind === "SecretSetUnionRefused") return union;
    if (union.kind === "Unreadable") throw new Error(unreadableSecretSet("turns.send", union).detail);
    const model = namedModel(runs);
    const credential = harnessCredentialOf(this.bootEntry(harness), union.members, model, now);
    if (credential?.kind === "Expired") return { kind: "CredentialRefused", personaId, refusal: credential };
    const unsupported = model === null || !checksModel ? null : unsupportedModel(credential, model);
    return unsupported === null ? null : { kind: "CredentialRefused", personaId, refusal: unsupported };
  }

  private async admitStart(
    tenantId: string,
    input: NewSession,
    now: number,
    eligible: ReadonlySet<string> | null = null,
  ): Promise<Admitted | StartNotAdmitted> {
    const { start } = input;
    const tags = this.startTags(input.startedBy, start.tags ?? []);
    if (tags.length > SESSION_TAG_LIMIT) return { kind: "TagsOverLimit", tagCount: tags.length };
    const image = await this.imageAvailability(input.harness, input.harnessVersion, now);
    if (image.kind === "ReleaseUnreadable") return image;
    if (await deployDraining(this.env.RELEASES)) return { kind: "Draining" };
    const runs: RunModel =
      start.model === undefined
        ? await this.followedModel(tenantId, start.personaId, input.harness)
        : { model: start.model, model_source: "Call" };
    if (runs.model_source !== "Call") {
      const refused = this.credentialRefusal(start.personaId, input.harness, runs, true, now);
      if (refused !== null) return refused;
    }
    const persona = this.boxSize(start.personaId);
    const box = { boxMemoryMib: start.boxMemoryMib ?? persona.boxMemoryMib, boxDiskMib: persona.boxDiskMib };
    const usages = this.listHostUsage(tenantId);
    const fleet = withReportedHealth(await listHosts(this.env, tenantId), usages);
    const hosts = this.harnessHosts(input.harness, fleet, usages).filter(
      (host) => eligible === null || eligible.has(host.hostId),
    );
    const taking = this.takingHosts(runs, hosts, usages);
    const placement = placeSession(taking, usages, image.image, () => box, this.heldBoxes(), this.retainedDisks());
    const cause = placement.kind === "Refused" ? neverPlaceable(hosts, usages, image.image, box) : null;
    if (cause !== null) return { kind: "NeverPlaceable", cause };
    return {
      kind: "Admitted",
      image: image.image,
      hosts: fleet,
      usages,
      placement,
      line: eligible === null ? this.pickLine(taking, usages, image.image, box) : null,
      start: {
        input: { ...input, start: { ...start, model: runs.model } },
        modelSource: runs.model_source,
        tags,
        box,
        boxRetention: start.boxRetention ?? persona.boxRetention,
      },
    };
  }

  protected async queueSetup(
    tenantId: string,
    input: NewSession,
    now: number,
    hostIds: readonly [string, ...string[]],
    current: () => boolean,
    record: (sessionId: string) => void,
  ): Promise<StartNotAdmitted | null> {
    const admitted = await this.admitStart(tenantId, input, now, new Set(hostIds));
    if (admitted.kind !== "Admitted") return admitted;
    const { start, placement } = admitted;
    const hostId = placement.kind === "Placed" ? placement.host.hostId : hostIds[0];
    const session = { ...startRow(newId(), start, hostId, newId(), now), state: "Stopped" };
    const stored = this.records.transaction(() => {
      if (!current()) return false;
      this.insertStart(session, newId(), start, record);
      return true;
    });
    if (stored) await this.wakeDiskShort(tenantId, [session.box_disk_mib]);
    return null;
  }

  private queueStart(
    tenantId: string,
    input: NewSession,
    issue: IssueOfSession | null,
    now: number,
  ): Promise<SessionStarted<StartedSession>>;
  private queueStart(
    tenantId: string,
    input: NewSession,
    issue: IssueOfSession | null,
    now: number,
    claim: Claim | null,
  ): Promise<SessionStarted<StartedSession> | { kind: "NotFound" }>;
  private async queueStart(
    tenantId: string,
    input: NewSession,
    issue: IssueOfSession | null,
    now: number,
    claim: Claim | null = null,
  ): Promise<SessionStarted<StartedSession> | { kind: "NotFound" }> {
    const admitted = await this.admitStart(tenantId, input, now);
    if (admitted.kind !== "Admitted") return admitted;
    const queued: QueuedStart = { ...admitted.start, boxId: newId(), issue };
    const sessionId = newId();
    const turnId = newId();
    const { hosts, usages, placement, line } = admitted;
    if (placement.kind === "Refused" && this.allOffline(placement.hosts))
      return { kind: "Unplaced", hosts: placement.hosts };
    const drain: Drain = { ...newDrain(), reads: { hosts, usages, held: this.heldBoxes() } };
    const claimStart = (): StartPrebuildRefused | "Superseded" | null => {
      const refused = this.prebuildStartRefusal(input.start.repository, input.start.noPrebuild === true);
      if (refused !== null) return refused;
      const { startedBy } = input;
      if (startedBy.kind === "Trigger" && this.records.fired(startedBy)) return "Superseded";
      if (claim !== null && claim() !== null) return "Superseded";
      if (startedBy.kind === "Trigger" && !this.records.fire(startedBy, now) && claim === null) return "Superseded";
      return null;
    };
    let refused: StartPrebuildRefused | "Superseded" | null = null;
    if (line !== null) {
      const { prompt } = input.start;
      const waiting = { turnId, sessionId, hostId: line, sender: input.startedBy, model: "", createdAt: now };
      const given = await this.startInLine(waiting, { prompt }, queued.box, now, () => {
        const unclaimed = claimStart();
        if (unclaimed !== null) return unclaimed;
        const kept = { ...queued.input, start: { ...queued.input.start, prompt: PROMPT_ON_HOST } };
        this.insertQueuedStart(sessionId, turnId, { ...queued, input: kept, name: this.newName() }, now, LINED_START);
        return null;
      });
      if (given.kind === "Unanswered") return this.unanswered(tenantId, line, given.answer);
      refused = given.stored;
      if (refused === null) {
        const session = this.presentSession(tenantId, sessionId);
        return { kind: "Started", started: { session, turn: { ...session.lastTurn, prompt } } };
      }
    }
    if (
      refused === null &&
      placement.kind === "Placed" &&
      placement.evict.length === 0 &&
      this.waitingHeads(null).length === 0
    ) {
      const session = { ...startRow(sessionId, queued, "", queued.boxId, now), state: "Stopped" };
      const take = (): boolean => {
        refused = claimStart();
        return refused === null;
      };
      const runs: RunModel = { model: session.model, model_source: session.model_source };
      const target: AttemptTarget = { kind: "Placed", host: placement.host, boxId: queued.boxId };
      const start = { session, start: queued, take };
      const sent = await this.commitAttempt(tenantId, session, turnId, runs, target, drain, now, start);
      if (sent === "Requeued") await this.runQueued(tenantId, turnId, drain);
    }
    if (refused === null && this.records.session(sessionId) === null) {
      refused = this.records.transaction(() => {
        const unclaimed = claimStart();
        if (unclaimed === null) this.insertQueuedStart(sessionId, turnId, { ...queued, name: this.newName() }, now);
        return unclaimed;
      });
      if (refused === null) await this.offerHeld(tenantId, null, drain);
    }
    if (refused === "Superseded") return { kind: "NotFound" };
    if (refused !== null) return refused;
    const placed = this.getTurn(tenantId, turnId);
    if (placed !== null)
      return { kind: "Started", started: { session: this.presentSession(tenantId, sessionId), turn: placed } };
    await this.wakeDiskShort(tenantId, [queued.box.boxDiskMib]);
    const session = this.presentSession(tenantId, sessionId);
    return { kind: "Started", started: { session, turn: session.lastTurn } };
  }

  private insertQueuedStart(
    sessionId: string,
    turnId: string,
    queued: QueuedStart,
    now: number,
    lined: typeof LINED_START | null = null,
  ): void {
    durableDb(this.ctx.storage, tenantSchema)
      .insert(tenantSchema.queuedStarts)
      .values({
        sessionId,
        turnId,
        input: JSON.stringify(queued),
        boxDiskMib: queued.box.boxDiskMib,
        createdAt: now,
        updatedAt: now,
        ...(lined === null ? {} : { ...lined, failedAt: iso(now) }),
      })
      .run();
  }

  changeMerged(input: TenantInput<"changeMerged">): TenantResult<"changeMerged">["merged"] {
    const { changeMerges } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const merge = and(eq(changeMerges.repository, input.repository), eq(changeMerges.pullNumber, input.pullNumber));
    const recorded = db.select({ pullNumber: changeMerges.pullNumber }).from(changeMerges).where(merge).get();
    if (recorded !== undefined) return { kind: "Recorded" };
    const merged = this.records.onBranch(input.repository, input.branch);
    const [session, ...others] = merged;
    if (session === undefined) return { kind: "Unmatched" };
    if (others.length > 0) return { kind: "Ambiguous", sessionIds: merged.map(({ sessionId }) => sessionId) };
    const { sessionId, personaId, repository } = session;
    const persona = this.personaRow(personaId);
    if (persona === null) {
      throw new Error(
        `session ${sessionId} merged pull request ${input.pullNumber} on ${repository}, but its persona ${personaId} no longer exists, so the merge has no persona name to record`,
      );
    }
    const point = changeMergedPointOf(input.tenantId, {
      metric: CHANGE_MERGED_METRIC,
      at: new Date(input.mergedAt).toISOString(),
      value: 1,
      dimensions: {
        personaId,
        personaName: persona.name,
        sessionId,
        repository,
        pull: String(input.pullNumber),
        ...(session.details.modelSource === "Harness" ? {} : { model: session.model }),
      },
    });
    metricSink(this.env).write(point);
    this.records.transaction(() => {
      const inserted = db
        .insert(changeMerges)
        .values({ repository: input.repository, pullNumber: input.pullNumber })
        .onConflictDoNothing()
        .returning({ pullNumber: changeMerges.pullNumber })
        .all();
      if (inserted.length === 0) return;
      this.appendEvent(
        {
          event: "ChangeMerged",
          repository,
          commitRange: input.commitRange,
          sessionId,
        },
        input.now,
      );
    });
    return { kind: "Recorded" };
  }

  private insertStart(
    session: SessionRow,
    turnId: string,
    { input, issue }: AdmittedStart & { issue?: IssueOfSession | null },
    record?: (sessionId: string) => void,
  ): TurnRow {
    const inserted = this.insertSession({
      ...session,
      details: {
        ...session.details,
        issue: issue ?? undefined,
        connectorIds: personaConnectorIds(this.ctx.storage, session.persona_id),
      },
    });
    if (input.startedBy.kind === "Turn") this.recordProgress(input.startedBy.sessionId);
    const send = { prompt: input.start.prompt };
    const turn = this.newTurn(
      inserted,
      session.host_id,
      session.box_id,
      send,
      session.created_at,
      input.startedBy,
      turnId,
    );
    if (record !== undefined) {
      this.records.write();
      record(session.session_id);
    }
    return turn;
  }

  private dropQueuedStart<K extends "Stopping" | "Archived">(
    tenantId: string,
    sessionId: string,
    kind: K,
    now: number,
  ): { kind: K; session: Session } | { kind: "NotFound" } {
    const queued = this.queuedRead(tenantId, sessionId);
    if (queued === null) return { kind: "NotFound" };
    const verb = kind === "Stopping" ? "stopped" : "archived";
    const detail = `the session was ${verb} while the turn waited for a box, so the turn never ran`;
    this.records.transaction(() => {
      for (const turn of queued.turns) {
        if (turn.state === "Offered") this.appendTurnFailed(sessionId, turn.turnId, "Cancelled", detail, now, false);
      }
      this.appendEvent({ event: kind === "Stopping" ? "SessionStopped" : "SessionArchived", sessionId }, now);
      this.deleteCancelledStart(sessionId, now);
    });
    return { kind, session: queued.session };
  }

  private deleteCancelledStart(sessionId: string, now: number): void {
    this.startEnded(sessionId, "SessionArchived", now);
    const { cancelledStartDeliveries, queuedStarts, triggers } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    this.line.leave(this.line.of(sessionId), now);
    const queued = this.queuedStartRow("session_id", sessionId);
    if (queued !== null) this.forgetFailedTries(queued.turn_id);
    const turns = [
      ...(queued === null ? [] : [{ turnId: queued.turn_id, prompt: queued.start.input.start.prompt }]),
      ...this.queuedSends(sessionId).map((send) => ({ turnId: send.turn_id, prompt: lostSend(send).prompt })),
    ];
    const inFiles = turns.filter(({ prompt }) => prompt === "");
    this.dropPrompts(inFiles.map(({ turnId }) => turnPromptKey(this.tenantName(), turnId)));
    const startedBy = queued?.start.input.startedBy;
    if (startedBy?.kind === "Trigger") {
      const { triggerId, deliveryId } = startedBy;
      const held = db.select().from(triggers).where(eq(triggers.triggerId, triggerId)).get();
      if (held !== undefined) db.insert(cancelledStartDeliveries).values({ sessionId, triggerId, deliveryId }).run();
    }
    db.delete(queuedStarts).where(eq(queuedStarts.sessionId, sessionId)).run();
  }

  private queuedSends(sessionId: string): QueuedSendRow[] {
    const { queuedStartSends } = tenantSchema;
    return durableDb(this.ctx.storage, tenantSchema)
      .select({
        turn_id: queuedStartSends.turnId,
        send: queuedStartSends.send,
        caller: queuedStartSends.caller,
        created_at: queuedStartSends.createdAt,
      })
      .from(queuedStartSends)
      .where(eq(queuedStartSends.sessionId, sessionId))
      .orderBy(queuedStartSends.createdAt, rowId(queuedStartSends))
      .all();
  }

  private queuedOwner(turnId: string): string | null {
    const { queuedStarts, queuedStartSends } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const owner = db
      .select({ session_id: queuedStarts.sessionId })
      .from(queuedStarts)
      .where(eq(queuedStarts.turnId, turnId))
      .unionAll(
        db
          .select({ session_id: queuedStartSends.sessionId })
          .from(queuedStartSends)
          .where(eq(queuedStartSends.turnId, turnId)),
      )
      .get();
    return owner?.session_id ?? this.line.turn(turnId)?.sessionId ?? null;
  }

  private queuedTurn(tenantId: string, turnId: string): Turn | null {
    const owner = this.queuedOwner(turnId);
    if (owner === null) return null;
    const turns = this.queuedRead(tenantId, owner)?.turns ?? this.linedTurns(tenantId, owner);
    return turns.find((turn) => turn.turnId === turnId) ?? null;
  }

  private linedTurns(tenantId: string, sessionId: string, stale: StaleHosts = NONE_STALE): Turn[] {
    const boxId =
      this.records.session(sessionId)?.boxId ?? this.queuedStartRow("session_id", sessionId)?.session.box_id;
    return this.line.of(sessionId).map(({ turnId, hostId, sender, createdAt }) =>
      TurnSchema.parse({
        turnId,
        tenantId,
        sessionId,
        boxId,
        sender: shownSender(sender),
        prompt: PROMPT_ON_HOST,
        lineCount: 0,
        createdAt,
        updatedAt: createdAt,
        ...inFlightState("Offered", hostId, stale),
      }),
    );
  }

  private queuedRead(tenantId: string, sessionId: string, stale: StaleHosts = NONE_STALE): QueuedRead | null {
    const row = this.queuedStartRow("session_id", sessionId);
    if (row === null) return null;
    const { input, tags, boxRetention, boxId, issue } = row.start;
    const startFailure =
      row.failed_at === null
        ? undefined
        : { reason: row.failure_reason, detail: row.failure_detail, failedAt: row.failed_at };
    const queuedTurn = (
      turnId: string,
      sender: SentBy,
      { prompt, goal, failure = startFailure }: Omit<LostSend, "failure"> & { failure?: typeof startFailure },
      createdAt: number,
    ): Turn => {
      const text = shownText(prompt, turnPromptKey(tenantId, turnId));
      const turn = TurnSchema.parse({
        turnId,
        tenantId,
        sessionId,
        boxId,
        sender: shownSender(sender),
        ...text,
        ...(goal === undefined ? {} : { goal }),
        lineCount: 0,
        createdAt,
        updatedAt: createdAt,
        ...(failure === undefined ? { state: "Offered" } : { state: "Failed", ...failure }),
      });
      return { ...turn, ...text };
    };
    const first = queuedTurn(row.turn_id, input.startedBy, { prompt: input.start.prompt }, row.created_at);
    const queuedSends = this.queuedSends(sessionId);
    const sends = queuedSends.map((send) =>
      queuedTurn(send.turn_id, JSON.parse(send.caller), lostSend(send), send.created_at),
    );
    const waiting = row.lined ? this.linedTurns(tenantId, sessionId, stale) : [first];
    const turns = [...waiting, ...sends].sort((one, other) => one.createdAt - other.createdAt);
    const lastTurn = turns.at(-1) ?? first;
    const session = SessionSchema.parse({
      sessionId,
      name: row.start.name,
      tenantId,
      principalId: input.principalId,
      startedBy: input.startedBy,
      tags: [...tags].sort(),
      personaId: input.start.personaId,
      repository: input.start.repository,
      origin: issue === null ? { kind: "Prompt" } : { kind: "Issue", ...issue },
      spineItem: input.start.spineItem,
      harness: input.harness,
      harnessVersion: input.harnessVersion,
      model: namedModel(this.queuedModel(sessionId) ?? row.session) ?? undefined,
      boxRetention,
      boxMemoryMib: row.start.box.boxMemoryMib,
      state: "Queued",
      lastTurnId: lastTurn.turnId,
      lastTurnState: lastTurn.state,
      lastTurnAt: iso(lastTurn.createdAt),
      lastTurn,
      createdAt: row.created_at,
      updatedAt: lastTurn.createdAt,
    });
    return { session: { ...session, lastTurn }, turns };
  }

  private insertSession(session: SessionRow): SessionRecord {
    return this.records.insertSession({
      sessionId: session.session_id,
      state: SessionStateSchema.parse(session.state),
      principalId: session.principal_id,
      personaId: session.persona_id,
      repository: session.repository,
      harness: session.harness,
      harnessVersion: session.harness_version,
      model: session.model,
      hostId: session.host_id,
      boxId: session.box_id,
      boxMemoryMib: session.box_memory_mib,
      nextBox: toNextBox({}),
      refusedWakes: "{}",
      boxDiskMib: session.box_disk_mib,
      lastLineSeq: session.last_line_seq,
      createdAt: session.created_at,
      updatedAt: session.updated_at,
      details: {
        ...session.details,
        modelSource: session.model_source,
        name: session.name ?? this.newName(),
      },
    });
  }

  private wakeName({ state, details: { name } }: SessionRecord): string | undefined {
    return state !== "Archived" || name === undefined || this.nameFree(name) ? name : this.newName();
  }

  private newName(): string | undefined {
    return drawName((name) => this.nameFree(name)) ?? undefined;
  }

  private nameFree(name: string): boolean {
    return this.records.sessionNamed(name) === null && this.queuedNamed(name) === null;
  }

  private queuedNamed(name: string): string | null {
    const { queuedStarts } = tenantSchema;
    const named = durableDb(this.ctx.storage, tenantSchema)
      .select({ sessionId: queuedStarts.sessionId })
      .from(queuedStarts)
      .where(eq(query`json_extract(${queuedStarts.input}, '$.name')`, name))
      .get();
    return named?.sessionId ?? null;
  }

  private recordProgress(sessionId: string): void {
    for (const { subscriptionId } of this.records.openSubscriptions(sessionId))
      this.records.updateSubscription(subscriptionId, { details: { startRefusalsInARow: 0 } });
  }

  private claimed(sessionId: string, claim: Claim | null): SendRefusal | null {
    if (claim === null) return null;
    if (this.sessionRow(sessionId)?.state === "Failed") return { kind: "Failed", ...this.sessionFailure(sessionId) };
    return claim();
  }

  private committed<Committed>(
    sessionId: string,
    claim: Claim | null,
    commit: () => Committed | SendRefusal,
  ): Committed | SendRefusal {
    return this.records.transaction(() =>
      this.deleting.has(sessionId) || (this.sessionRow(sessionId) === null && !this.queuesStart(sessionId))
        ? { kind: "NotFound" }
        : (this.claimed(sessionId, claim) ?? commit()),
    );
  }

  private sendWaiting(
    tenantId: string,
    session: SessionRow,
    send: TurnSend,
    sender: SentBy,
    now: number,
    claim: Claim | null,
  ): Sent {
    const turn = this.committed(session.session_id, claim, () => {
      if (sender.kind === "Turn") this.recordProgress(sender.sessionId);
      const current = this.records.presentSession(session.session_id);
      return this.newTurn(current, session.host_id, session.box_id, send, now, sender);
    });
    if ("kind" in turn) return turn;
    const waiting = this.records.presentSession(turn.session_id);
    return { kind: "Sent", turn: this.shownTurn(tenantId, turn, waiting, NONE_STALE) };
  }

  private sendQueued(
    tenantId: string,
    sessionId: string,
    send: TurnSend,
    sender: SentBy,
    now: number,
    claim: Claim | null,
  ): Sent {
    const turnId = newId();
    const refused = this.records.transaction(() => {
      const refusal = this.claimed(sessionId, claim);
      if (refusal !== null) return refusal;
      if (sender.kind === "Turn") this.recordProgress(sender.sessionId);
      const { queuedStarts, queuedStartSends } = tenantSchema;
      const db = durableDb(this.ctx.storage, tenantSchema);
      db.insert(queuedStartSends)
        .values({ turnId, sessionId, send: JSON.stringify(send), caller: JSON.stringify(sender), createdAt: now })
        .run();
      db.update(queuedStarts).set({ updatedAt: now }).where(eq(queuedStarts.sessionId, sessionId)).run();
      return null;
    });
    if (refused !== null) return refused;
    const turn = this.queuedTurn(tenantId, turnId);
    if (turn === null) throw new Error(`turn ${turnId} vanished while it was sent to queued start ${sessionId}`);
    return { kind: "Sent", turn };
  }

  private async sendModel(tenantId: string, sessionId: string, send: TurnSend): Promise<RunModel | null> {
    if (send.model !== undefined) return { model: send.model, model_source: "Call" };
    const placed = this.sessionRow(sessionId);
    const runs = placed ?? this.queuedModel(sessionId);
    if (runs === null || runs.model_source === "Call") return runs;
    const session = placed ?? this.queuedStartRow("session_id", sessionId)?.session;
    if (session === undefined) return null;
    return this.followedModel(tenantId, session.persona_id, session.harness);
  }

  protected async sendTurn(
    tenantId: string,
    sessionId: string,
    send: TurnSend,
    sender: SentBy,
    hosts: HostRecord[],
    now: number,
    claim: Claim | null = null,
    onRefused: SendRefusedBy = () => undefined,
  ): Promise<Sent> {
    const draining = await deployDraining(this.env.RELEASES);
    const runs = await this.sendModel(tenantId, sessionId, send);
    const placed = this.sessionRow(sessionId);
    const session = this.sessionOrStart(sessionId);
    if (session === null || runs === null || this.deleting.has(sessionId)) return { kind: "NotFound" };
    if (session.state === "Failed") return { kind: "Failed", ...this.sessionFailure(sessionId) };
    const checksModel = send.model !== undefined || runs.model_source === "Persona";
    const refused = this.credentialRefusal(session.persona_id, session.harness, runs, checksModel, now);
    if (refused !== null) return refused;
    if (draining) return { kind: "Draining" };
    const line = await this.lineOf(tenantId, session, runs);
    if (line !== null) return this.sendToLine(tenantId, line, session, send, sender, now, claim, onRefused);
    if (placed === null) return this.sendQueued(tenantId, sessionId, send, sender, now, claim);
    if (session.state === "Stopping" || this.inFlightTurns(sessionId).length > 0)
      return this.sendWaiting(tenantId, session, send, sender, now, claim);
    const home = hosts.find((host) => host.hostId === session.host_id && host.state !== "Revoked");
    const online = home !== undefined && !this.becamePresent(this.hostHeadroom(session.host_id));
    if (online && !isCold(session.state)) {
      if (this.underPressure(session.host_id)) {
        const [usage] = this.hostUsageWithout(tenantId, null, session.host_id);
        if (usage === undefined) throw new Error(`host ${session.host_id} is under pressure with no report`);
        const pressed: Extract<Sent, { kind: "Unplaced" }> = {
          kind: "Unplaced",
          hosts: [{ kind: "Unplaceable", host: home, reason: "UnderPressure", usage }],
        };
        onRefused({ hostId: session.host_id }, session, pressed);
        return pressed;
      }
      const turn = this.runTurn(session, send, sender, now, claim);
      if ("kind" in turn) return turn;
      await this.offer(tenantId, session, turn);
      return { kind: "Sent", turn: this.presentTurn(tenantId, turn.turn_id) };
    }
    const missingTurnIds = isCold(session.state) ? [] : this.unsnapshottedTurns(sessionId);
    if (missingTurnIds.length > 0) {
      const stranded: Extract<Sent, { kind: "Stranded" }> = { kind: "Stranded", missingTurnIds };
      onRefused({ hostId: session.host_id }, session, stranded);
      return stranded;
    }
    const image = await this.imageAvailability(session.harness, this.bootEntry(session.harness).harnessVersion, now);
    if (image.kind === "ReleaseUnreadable") return image;
    const former = await hostOf(this.env.DB, tenantId, session.host_id);
    const from = former === null ? "a removed host" : `host ${former.name}`;
    const admitted = await this.hostRecords(tenantId, session.harness);
    const current = this.sessionRow(sessionId);
    if (current === null) return { kind: "NotFound" };
    if (current.state === "Failed") return { kind: "Failed", ...this.sessionFailure(sessionId) };
    if (current.state === "Stopping" || this.inFlightTurns(sessionId).length > 0)
      return this.sendWaiting(tenantId, current, send, sender, now, claim);
    const stranded = isCold(current.state) ? [] : this.unsnapshottedTurns(sessionId);
    if (stranded.length > 0) {
      const refusal: Extract<Sent, { kind: "Stranded" }> = { kind: "Stranded", missingTurnIds: stranded };
      onRefused({ hostId: current.host_id }, current, refusal);
      return refusal;
    }
    const usages = this.listHostUsage(tenantId);
    const place = (candidates: HostRecord[]) =>
      placeSession(
        candidates,
        usages,
        image.image,
        () => nextBoxSizeOf(current),
        this.heldBoxes(),
        this.retainedDisks().filter((each) => each.sessionId !== sessionId),
      );
    const discarding = this.discardingHosts(sessionId);
    const undiscarded = admitted.filter((host) => !discarding.has(host.hostId));
    const open = this.takingHosts(runs, undiscarded, usages);
    const stayable = open.filter((host) => host.hostId === current.host_id && host.state === "Online");
    const stays =
      current.state !== "Archived" && !this.staleHosts().has(current.host_id) && stayable.length > 0
        ? place(stayable)
        : null;
    const placement = stays?.kind === "Placed" && stays.evict.length === 0 ? stays : place(open);
    const awaitsNewerHost =
      placement.kind === "Refused" && runs.model_source === "Harness" && place(undiscarded).kind === "Placed";
    const held =
      placement.kind === "Refused" &&
      !this.allOffline(placement.hosts) &&
      isCold(current.state) &&
      (this.fitsSomeHost(
        placement.hosts.flatMap(({ reason, host }) =>
          reason === "Paused" && usages.some(({ hostId }) => hostId === host.hostId) ? [host] : [],
        ),
        usages,
        image.image,
        nextBoxSizeOf(current),
      ) ||
        !placement.hosts.some(({ reason }) => reason === "UnderPressure")) &&
      this.fitsSomeHost(admitted, usages, image.image, nextBoxSizeOf(current));
    if (placement.kind === "Refused" && !held && !awaitsNewerHost) {
      const unplaced: Extract<Sent, { kind: "Unplaced" }> = { kind: "Unplaced", hosts: placement.hosts };
      onRefused({ box: nextBoxSizeOf(current), architectures: image.image.architectures }, current, unplaced);
      return unplaced;
    }
    if (placement.kind === "Refused") {
      const waiting = this.sendWaiting(tenantId, current, send, sender, now, claim);
      if (waiting.kind !== "Sent") return waiting;
      this.holdsTurn(current, waiting.turn.turnId, placement, undiscarded, usages, image.image, now);
      if (!isCold(current.state)) await this.discardBox(sessionId, current.host_id, current.box_id);
      await this.wakeDiskShort(tenantId, [current.box_disk_mib]);
      return waiting;
    }
    if (current.state === "Suspended" && placement.evict.length > 0) {
      const waiting = this.sendWaiting(tenantId, current, send, sender, now, claim);
      if (waiting.kind === "Sent") await this.evictBoxes(tenantId, placement.evict, now);
      return waiting;
    }
    const hostId = placement.host.hostId;
    const boxed = inNextBox(current, hostId, newId());
    const turn = this.committed(sessionId, claim, () => {
      this.settleSnapshotRequests(current, from, placement.host.name, iso(now));
      return this.runTurn(boxed, send, sender, now, null);
    });
    if ("kind" in turn) return turn;
    await this.discardLeftDisk(sessionId, hostId);
    if (!isCold(current.state)) await this.discardBox(sessionId, current.host_id, current.box_id);
    await this.offerAfter(tenantId, boxed, turn, placement.evict, current);
    return { kind: "Sent", turn: this.presentTurn(tenantId, turn.turn_id) };
  }

  private keepsLine(hostId: string): boolean {
    const { hostDrains } = tenantSchema;
    const draining = durableDb(this.ctx.storage, tenantSchema)
      .select({ hostId: hostDrains.hostId })
      .from(hostDrains)
      .where(eq(hostDrains.hostId, hostId))
      .get();
    return this.work.takesFrom(hostId) && this.speaksLine(hostId) && draining === undefined;
  }

  private speaksLine(hostId: string): boolean {
    return (this.hostHeadroom(hostId)?.channel_protocol ?? 0) >= LINE_CHANNEL_PROTOCOL;
  }

  private async endLostTurns(tenantId: string, hostId: string): Promise<void> {
    const waiting = this.line.on(hostId);
    if (waiting.length === 0) return;
    const kept = this.speaksLine(hostId) ? await this.line.kept(hostId, waiting) : [];
    const detail = `host ${await this.hostName(tenantId, hostId)} came back without this turn in its line, so the turn never ran; send it again`;
    const lost = waiting.filter(({ turnId }) => !kept.includes(turnId) && this.line.turn(turnId) !== null);
    this.endLine(lost, "HostDropped", detail, Date.now());
  }

  private allOffline(hosts: readonly { reason: string; host: { hostId: string } }[]): boolean {
    return hosts.every(({ reason }) => reason === "NotOnline") && hosts.some(({ host }) => this.keepsLine(host.hostId));
  }

  private pickLine(
    fleet: FleetHost[],
    usages: ReportedHostUsage[],
    image: ImageAvailability,
    box: BoxSize,
    sessionId: string | null = null,
  ): string | null {
    const hosts = fleet.map((host) => (this.keepsLine(host.hostId) ? { ...host, ...LINE_ADMISSION } : host));
    const lines = hosts.filter(
      (host) =>
        this.keepsLine(host.hostId) &&
        this.reportRefusesOffer(host.hostId) === null &&
        host.placement !== "Paused" &&
        neverPlaceable([host], usages, image, box) === null,
    );
    const keptOn = sessionId === null ? undefined : this.keptDisk(sessionId)?.hostId;
    if (lines.length === 0 || lines.some(({ hostId }) => hostId === keptOn))
      return lines.length === 0 ? null : (keptOn ?? null);
    const lengths = this.line.lengths();
    const roomy = placeSession(
      hosts.filter(({ hostId }) => !lengths.has(hostId)),
      usages,
      image,
      () => box,
      this.heldBoxes(),
      this.retainedDisks().filter((each) => each.sessionId !== sessionId),
    );
    if (roomy.kind === "Placed" && roomy.evict.length === 0)
      return this.keepsLine(roomy.host.hostId) ? roomy.host.hostId : null;
    const length = ({ hostId }: FleetHost): number => lengths.get(hostId) ?? 0;
    return lines.reduce((shortest, each) => (length(each) < length(shortest) ? each : shortest)).hostId;
  }

  protected async lineOf(tenantId: string, session: SessionRow, runs: RunModel): Promise<string | null> {
    const { session_id: sessionId, host_id: hostId, state, harness } = session;
    const [first] = this.line.of(sessionId);
    if (first !== undefined) return first.hostId;
    if (this.records.session(sessionId) === null || this.setupBuild(sessionId) !== null) return null;
    if (this.waitingTurns(sessionId).length > 0) return null;
    const usages = this.listHostUsage(tenantId);
    if (!isCold(state) && (state !== "Idle" || this.hostPresent(hostId))) {
      const usage = usages.find((each) => each.hostId === hostId);
      const fits = usage !== undefined && nextBoxSizeOf(session).boxMemoryMib <= usage.memoryBudgetMib;
      return fits && this.keepsLine(hostId) ? hostId : null;
    }
    if (!isCold(state) && this.unsnapshottedTurns(sessionId).length > 0) return null;
    if (!usages.some((usage) => this.keepsLine(usage.hostId))) return null;
    const image = await this.imageAvailability(harness, this.bootEntry(harness).harnessVersion, Date.now());
    if (image.kind === "ReleaseUnreadable") return null;
    const discarding = this.discardingHosts(sessionId);
    const hosts = (await this.hostRecords(tenantId, harness)).filter((host) => !discarding.has(host.hostId));
    return this.pickLine(this.takingHosts(runs, hosts, usages), usages, image.image, nextBoxSizeOf(session), sessionId);
  }

  private async unanswered(
    tenantId: string,
    hostId: string,
    answer: Extract<Given<never>, { kind: "Unanswered" }>["answer"],
  ): Promise<Extract<Sent, { kind: "Unplaced" }>> {
    const host = (await this.hostRecords(tenantId)).find((each) => each.hostId === hostId);
    if (host === undefined)
      throw new Error(`tenant ${tenantId} gave an order to host ${hostId}, which it does not list`);
    const refusal = answer.type === "OrderRefused" ? answer.detail : undefined;
    return { kind: "Unplaced", hosts: [{ kind: "Unplaceable", host, reason: "NotOnline" }], refusal };
  }

  private startInLine<Refusal>(
    turn: LineTurn,
    { prompt, goal }: TurnSend,
    box: BoxSize,
    now: number,
    store: () => Refusal | null,
  ): Promise<Given<Refusal | null>> {
    const { turnId, sessionId, hostId } = turn;
    const order = {
      type: "TurnStart" as const,
      turnId,
      sessionId,
      prompt,
      ...(goal === undefined ? {} : { goal }),
      ...box,
    };
    return this.line.give(turnId, hostId, order, now, () =>
      this.records.transaction(() => {
        const refusal = store();
        if (refusal === null) this.line.add(turn);
        return refusal;
      }),
    );
  }

  protected async sendToLine(
    tenantId: string,
    hostId: string,
    session: SessionRow,
    send: TurnSend,
    sender: SentBy,
    now: number,
    claim: Claim | null = null,
    onRefused: SendRefusedBy = () => undefined,
  ): Promise<Sent> {
    const { session_id: sessionId } = session;
    const turn = { turnId: newId(), sessionId, hostId, sender, model: send.model ?? "", createdAt: now };
    const given = await this.startInLine(turn, send, nextBoxSizeOf(session), now, () =>
      this.committed(sessionId, claim, () => {
        if (sender.kind === "Turn") this.recordProgress(sender.sessionId);
        return null;
      }),
    );
    if (given.kind === "Unanswered") {
      const isWake = sender.kind === "Trigger" || sender.kind === "ControlPlane";
      if (isWake && given.answer.type === "OrderUnanswered" && this.hostPresent(hostId))
        return this.sendWaiting(tenantId, session, send, sender, now, claim);
      const refused = await this.unanswered(tenantId, hostId, given.answer);
      if (this.records.session(sessionId) !== null) onRefused({ hostId }, session, refused);
      return refused;
    }
    if (given.stored !== null) return given.stored;
    const waiting = this.queuedTurn(tenantId, turn.turnId) ?? this.presentTurn(tenantId, turn.turnId);
    return { kind: "Sent", turn: { ...waiting, prompt: send.prompt, goal: send.goal, promptFile: undefined } };
  }

  protected async turnReadyOn(tenantId: string, hostId: string, ready: TurnReady | Question): Promise<void> {
    const { sessionId } = ready;
    this.answering.add(sessionId);
    try {
      const asked = "waiting" in ready ? ready : await this.askedAgain(ready);
      if (asked !== null) await this.answerReady(tenantId, hostId, asked);
    } finally {
      this.answering.delete(sessionId);
    }
  }

  private async askedAgain({ hostId, sessionId, turnId, boxId }: Question): Promise<TurnReady | null> {
    const turnIds = this.line.of(sessionId).map((turn) => turn.turnId);
    const waiting = await this.line.prompts(hostId, turnIds);
    if (waiting === null || this.line.turn(turnId)?.hostId !== hostId) return null;
    if (waiting.some((turn) => turn.turnId === turnId)) return { type: "TurnReady", sessionId, boxId, waiting };
    this.line.ask(turnId, null);
    return null;
  }

  private async answerReady(tenantId: string, hostId: string, ready: TurnReady): Promise<void> {
    const { sessionId, boxId } = ready;
    const { ofOthers } = await this.misaskedTurns(hostId, ready);
    const waiting = ready.waiting.filter(({ turnId }) => !ofOthers.includes(turnId));
    const turnIds = waiting.map(({ turnId }) => turnId);
    await this.storePrompts(waiting);
    const rows = turnIds.map((each) => this.turnRow(each));
    const given = rows.find((row) => row !== null && this.awaitsClaim(row, hostId, row.box_id));
    const turnId = given?.turn_id ?? turnIds[0];
    if (turnId === undefined) throw new Error(`host ${hostId} asked for no turn of session ${sessionId}`);
    const own = { ...ready, waiting };
    if (this.line.turn(turnId)?.hostId === hostId && !(await this.takeFromLine(tenantId, hostId, turnId, own))) {
      this.line.ask(turnId, this.sessionBusy(sessionId) ? { boxId } : null);
      return;
    }
    const turn = this.turnRow(turnId);
    const goes = turn !== null && this.awaitsClaim(turn, hostId, turn.box_id);
    if (goes && (await this.goFromLine(tenantId, hostId, turn, boxId))) return;
    const notWanted = turnIds.filter((each) => this.line.turn(each)?.hostId !== hostId);
    await this.host(hostId).send({ type: "TurnWithdrawn", turnId, notWantedTurnIds: notWanted });
  }

  private sessionBusy(sessionId: string): boolean {
    return BUSY.includes(this.sessionOrStart(sessionId)?.state ?? "");
  }

  private noteFreed(before: SessionRecord | null, { sessionId, state }: SessionRecord): void {
    if (before !== null && BUSY.includes(before.state) && !BUSY.includes(state)) this.freed.add(sessionId);
  }

  protected async answerFreed(tenantId: string): Promise<void> {
    const freed = [...this.freed];
    this.freed.clear();
    for (const question of freed.flatMap((sessionId) => this.line.questionsOf(sessionId)))
      if (!this.signsRequests(question.hostId) && !this.sessionBusy(question.sessionId))
        await this.turnReadyOn(tenantId, question.hostId, question);
  }

  protected questionsOn(hostId: string): Question[] {
    return this.line.questionsOn(hostId).filter(({ sessionId }) => !this.sessionBusy(sessionId));
  }

  private async takeFromLine(
    tenantId: string,
    hostId: string,
    turnId: string,
    { sessionId, boxId, waiting }: TurnReady,
  ): Promise<boolean> {
    const found = this.sessionOrStart(sessionId);
    if (found === null) throw new Error(`turn ${turnId} waits in the line for session ${sessionId}, which is gone`);
    const model = this.line.turn(turnId)?.model ?? "";
    const runs = await this.offerModel(tenantId, turnId, found, model === "" ? found : calledModelOf(model));
    if (runs === null) return false;
    const host = await this.hostName(tenantId, hostId);
    const from =
      found.host_id === "" ? host : ((await hostOf(this.env.DB, tenantId, found.host_id))?.name ?? "removed");
    const read = await this.textsOf(sessionId);
    if (this.sessionBusy(sessionId)) return false;
    const written = await this.writeWaiting(found, runs, waiting, read);
    const texts = new Map([...read, ...[...written].map(([each, { text }]) => [each, text] as const)]);
    const now = Date.now();
    const left = this.records.transaction((): Placed | false | null => {
      const [head, ...rest] = this.linedOf(waiting, written).filter((lined) => written.has(lined.turnId));
      const start = this.queuedStartRow("session_id", sessionId);
      const session = this.sessionOrStart(sessionId);
      if (session === null || head?.turnId !== turnId) return null;
      if (session.state === "Failed") {
        const { reason, detail } = this.sessionFailure(sessionId);
        const never = `the session failed ${reason} before this turn started, so it never ran: ${detail}`;
        this.endLine(this.line.of(sessionId), reason, never, now);
        return null;
      }
      if (session.state !== "Idle" && !isCold(session.state)) return false;
      const warm = session.state === "Idle" && session.host_id === hostId && session.box_id === boxId;
      const boxed = warm ? session : inNextBox(session, hostId, start?.start.boxId ?? newId());
      const moved: SessionRow = { ...boxed, state: "Running", updated_at: now };
      if (start === null) {
        if (!warm && !isCold(session.state)) this.settleSnapshotRequests(session, `host ${from}`, host, iso(now));
        this.records.updateSession(sessionId, {
          state: "Running",
          hostId,
          boxId: moved.box_id,
          boxMemoryMib: moved.box_memory_mib,
          updatedAt: now,
          details: { name: this.wakeName(this.records.presentSession(sessionId)) },
        });
        this.leaveLine(head, hostId, moved.box_id);
        this.storeRun(this.markOffered(turnId), runs);
        this.fold(session.harness, this.presentTurnRow(turnId), true, texts, rest);
      } else {
        const subscriptions = this.records.queuedSubscriptions(sessionId);
        const sends = this.queuedSends(sessionId);
        const { queuedStarts } = tenantSchema;
        durableDb(this.ctx.storage, tenantSchema).delete(queuedStarts).where(eq(queuedStarts.turnId, turnId)).run();
        this.line.take([turnId]);
        const { input } = start.start;
        const { prompt } = { ...head, ...head.column };
        const prompted = { ...start.start, input: { ...input, start: { ...input.start, prompt } } };
        this.insertStart({ ...moved, ...runs }, turnId, prompted);
        this.fold(session.harness, this.markOffered(turnId), true, texts, rest);
        const started = this.records.presentSession(sessionId);
        for (const lost of sends) {
          const { failure, ...send } = lostSend(lost);
          if (failure === undefined) continue;
          const sender = JSON.parse(lost.caller);
          this.newTurn(started, hostId, moved.box_id, send, lost.created_at, sender, lost.turn_id);
          this.writeTurnFailure(lost.turn_id, failure.reason, failure.detail, failure.failedAt, 0, now);
        }
        this.startPlaced(sessionId, subscriptions, now);
      }
      return warm || isCold(session.state) ? null : session;
    });
    await this.deleteUnowned(waiting);
    if (left === false) return false;
    if (this.records.session(sessionId) !== null) await this.discardLeftDisk(sessionId, hostId);
    if (left !== null) await this.discardBox(sessionId, left.host_id, left.box_id);
    return true;
  }

  private async goFromLine(
    tenantId: string,
    hostId: string,
    turn: TurnRow,
    keptBoxId: string | undefined,
  ): Promise<boolean> {
    const { turn_id: turnId, session_id: sessionId, box_id: boxId } = turn;
    await this.host(hostId).raiseWake();
    const offer = await this.composeOffer(tenantId, toSessionRow(this.records.presentSession(sessionId)), turn);
    if (offer === null) return false;
    const prepared = await this.prepareOffer(tenantId, turnId, hostId, boxId, Date.now());
    if (prepared.kind === "Withdrawn") return false;
    const offered = this.presentTurnRow(turnId);
    if (offered.state === "Offered") {
      if (!(await this.opensTranscript(tenantId, offered))) {
        const now = this.turnRow(turnId);
        return this.awaitsClaim(now, hostId, boxId) && this.goFromLine(tenantId, hostId, now, keptBoxId);
      }
      this.startsRunning(offered, false, keptBoxId !== undefined && this.keptDisk(sessionId)?.boxId === keptBoxId);
    }
    const go = { ...offer, joinedTurnIds: [turnId, ...offered.details.foldedTurnIds] };
    await this.host(hostId).send(go, preparedOffer(go, prepared));
    return true;
  }

  protected endLine(turns: LineTurn[], reason: TurnFailureReason, detail: string, now: number): void {
    if (turns.length === 0) return;
    this.records.transaction(() => {
      this.line.leave(turns, now);
      for (const { turnId, sessionId, hostId, sender, createdAt } of turns) {
        const session = this.records.session(sessionId);
        if (session === null) continue;
        this.newTurn(session, hostId, session.boxId, { prompt: PROMPT_ON_HOST }, createdAt, sender, turnId);
        this.cancelWaiting(sessionId, turnId, reason, detail, now);
        this.restartStep(sessionId, now);
      }
      for (const turn of turns.toReversed()) {
        if (this.records.session(turn.sessionId) === null) this.failLinedStart(turn, reason, detail, now);
      }
    });
  }

  private failLinedStart(turn: LineTurn, reason: TurnFailureReason, detail: string, now: number): void {
    const { queuedStarts, queuedStartSends } = tenantSchema;
    const { turnId, sessionId, sender, createdAt } = turn;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const start = db
      .update(queuedStarts)
      .set({ failureReason: null, failureDetail: null, failedAt: null })
      .where(eq(queuedStarts.turnId, turnId))
      .returning({ turnId: queuedStarts.turnId })
      .get();
    if (start !== undefined) {
      this.failQueued(turnId, reason, detail, now);
      return;
    }
    const failure = { reason, detail: turnFailureDetail(detail), failedAt: iso(now) };
    const send = JSON.stringify({ prompt: PROMPT_ON_HOST, failure });
    db.insert(queuedStartSends)
      .values({ turnId, sessionId, send, caller: JSON.stringify(sender), createdAt })
      .run();
    this.appendTurnFailed(sessionId, turnId, reason, detail, now, false);
  }

  protected waitingText(connectorIds: string[], { prompt, goal }: Lined, _texts: Texts): WrittenPrompt["text"] {
    return { prompt: noticed(prompt, downConnectorNotice(connectorUses(this.ctx.storage, connectorIds))), goal };
  }

  private linedOf(waiting: TurnReady["waiting"], written?: ReadonlyMap<string, WrittenPrompt>): Lined[] {
    return waiting.flatMap(({ turnId, prompt, goal }) => {
      const turn = this.line.turn(turnId);
      return turn === null ? [] : [{ ...turn, prompt, goal, column: written?.get(turnId)?.column }];
    });
  }

  private async writeWaiting(
    { session_id: sessionId, persona_id: personaId, harness }: SessionRow,
    runs: RunModel,
    waiting: TurnReady["waiting"],
    texts: Texts,
  ): Promise<Map<string, WrittenPrompt>> {
    const session = this.records.session(sessionId);
    const connectorIds = session?.details.connectorIds ?? personaConnectorIds(this.ctx.storage, personaId);
    const lined = this.linedOf(waiting).map((each) => ({ ...each, text: this.waitingText(connectorIds, each, texts) }));
    const [head, ...rest] = lined;
    if (head === undefined) return new Map();
    const { turnId, text } = head;
    const all = new Map([...texts, ...lined.map((each) => [each.turnId, each.text] as const)]);
    const first = { turnId, source: this.lineFragment(head, all).source, prompt: text.prompt, goal: text.goal ?? null };
    const together = [head];
    this.foldedOffer(harness, first, () => {
      const next = rest[together.length - 1];
      return this.lineCandidate(runs, runs, next, all, () => next !== undefined && together.push(next));
    });
    const written = together.map(async (each) => {
      return [each.turnId, { text: each.text, column: await this.putTurn(each.turnId, each.text) }] as const;
    });
    return new Map(await Promise.all(written));
  }

  private putTurn(turnId: string, text: PromptText): Promise<Partial<PromptText>> {
    return putPrompt(this.env.STORE, turnPromptKey(this.tenantName(), turnId), text);
  }

  protected async writePrompt(ownerId: string, text: PromptText): Promise<StoredPrompt> {
    const promptId = newId();
    const storageKey = promptKey(this.tenantName(), ownerId, promptId);
    const column = await putPrompt(this.env.STORE, storageKey, text).catch((error: unknown) => {
      this.dropPrompts([storageKey]);
      throw error;
    });
    return { ...text, ...column, promptId };
  }

  protected async writePrompts<Owned extends PromptText & { triggerId: string }>(
    owned: Owned[],
  ): Promise<(Owned & StoredPrompt)[]> {
    const writes = await Promise.allSettled(
      owned.map(async (each) => ({ ...each, ...(await this.writePrompt(each.triggerId, { prompt: each.prompt })) })),
    );
    const written = writes.flatMap((write) => (write.status === "fulfilled" ? [write.value] : []));
    const failed = writes.find((write) => write.status === "rejected");
    if (failed === undefined) return written;
    this.dropPrompts(written.map(({ triggerId, promptId }) => promptKey(this.tenantName(), triggerId, promptId)));
    throw failed.reason;
  }

  private async deleteUnowned(waiting: TurnReady["waiting"]): Promise<void> {
    const unowned = waiting.filter(
      ({ turnId }) => this.records.turn(turnId) === null && this.queuedOwner(turnId) === null,
    );
    await this.deleteObjects(unowned.map(({ turnId }) => turnPromptKey(this.tenantName(), turnId)));
  }

  private promptOwed(turnId: string): boolean {
    if (this.line.turn(turnId) !== null) return false;
    return this.records.turn(turnId)?.prompt.startsWith(PROMPT_ON_HOST) ?? this.queuedOwner(turnId) !== null;
  }

  private async storePrompts(waiting: TurnReady["waiting"]): Promise<void> {
    const { queuedStarts, queuedStartSends } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const ended = waiting.filter(({ turnId }) => this.promptOwed(turnId));
    const written = await Promise.all(
      ended.map(async (each) => ({ ...each, ...(await this.putTurn(each.turnId, each)) })),
    );
    await this.deleteUnowned(ended);
    this.records.transaction(() => {
      for (const { turnId, prompt, goal } of written) {
        if (this.records.turn(turnId) !== null) this.records.updateTurn(turnId, { prompt, details: { goal } });
        db.update(queuedStarts)
          .set({ input: query`json_set(${queuedStarts.input}, '$.input.start.prompt', ${prompt})` })
          .where(eq(queuedStarts.turnId, turnId))
          .run();
        db.update(queuedStartSends)
          .set({ send: query`json_set(${queuedStartSends.send}, '$.prompt', ${prompt})` })
          .where(eq(queuedStartSends.turnId, turnId))
          .run();
      }
    });
  }

  protected tellHosts(): Promise<void> {
    return this.line.tellHosts((waiting) => this.storePrompts(waiting));
  }

  private async offerElsewhere(tenantId: string, session: SessionRow, turn: TurnRow): Promise<void> {
    const handoff = await this.placeElsewhere(tenantId, session, turn);
    if (handoff === null) return;
    await this.dispatchOffer(tenantId, turn.turn_id, handoff.hostId, handoff.offer);
  }

  private async placeElsewhere(tenantId: string, session: SessionRow, turn: TurnRow): Promise<Handoff | null> {
    const now = Date.now();
    const movable = this.unsnapshottedTurns(session.session_id).length === 0;
    const image = await this.imageAvailability(session.harness, this.bootEntry(session.harness).harnessVersion, now);
    if (image.kind === "ReleaseUnreadable") {
      await this.failTurn(tenantId, turn.turn_id, "ImageNotReleased", image.detail, iso(now));
      return null;
    }
    const from = `host ${await this.hostName(tenantId, session.host_id)}`;
    const fleet = await this.hostRecords(tenantId, session.harness);
    if (this.awaitsKeyRead(session.session_id) && this.requeue(turn.turn_id, session, "Stopped")) return null;
    const nextMemoryMib = nextBoxMemoryMib(this.records.presentSession(session.session_id));
    const moving: SessionRow = { ...session, next_box_memory_mib: nextMemoryMib };
    const discarding = this.discardingHosts(session.session_id);
    const usages = this.listHostUsage(tenantId);
    const hosts = this.buildHosts(session, fleet, usages).filter((host) => host.hostId !== session.host_id && movable);
    const placement = placeSession(
      this.takingHosts(turn, hosts, usages).filter((host) => !discarding.has(host.hostId)),
      usages,
      image.image,
      () => nextBoxSizeOf(moving),
      this.heldBoxes().filter((each) => each.sessionId !== session.session_id),
      this.retainedDisks().filter((each) => each.sessionId !== session.session_id),
    );
    if (this.holdsTurn(moving, turn.turn_id, placement, hosts, usages, image.image, now)) {
      await this.wakeDiskShort(tenantId, [session.box_disk_mib]);
      return null;
    }
    if (placement.kind === "Refused") {
      const healthy = !degradedOnly(placement.hosts);
      const reasons = placement.hosts.map(why).join(", ");
      const detail = healthy
        ? `no host of your tenant has room for the turn: ${reasons}; ${refusedAction(placement.hosts, "send the turn again")}`
        : `no host of your tenant is healthy enough to take the turn: ${reasons}`;
      await this.failTurn(tenantId, turn.turn_id, healthy ? "PoolExhausted" : "HostDegraded", detail, iso(now));
      return null;
    }
    const moved = inNextBox(moving, placement.host.hostId, newId());
    const { host_id: hostId, box_id: boxId, box_memory_mib: boxMemoryMib } = moved;
    this.settleSnapshotRequests(session, from, placement.host.name, iso(now));
    this.records.transaction(() => {
      this.records.updateSession(session.session_id, { hostId, boxId, boxMemoryMib, updatedAt: now });
      this.records.updateTurn(turn.turn_id, { hostId, boxId, updatedAt: now });
    });
    await this.discardLeftDisk(session.session_id, hostId);
    await this.discardBox(session.session_id, session.host_id, session.box_id);
    if (placement.evict.length > 0) return this.evictFirst(tenantId, moved, turn, placement.evict);
    const offer = await this.armOffer(tenantId, moved, turn);
    if (offer === null) return null;
    return { hostId, offer };
  }

  private keptDisk(sessionId: string): { hostId: string; boxId: string } | undefined {
    const session = this.records.presentSession(sessionId);
    const boxId = session.details.suspendedBox?.boxId;
    if (boxId === undefined) return undefined;
    const ran = this.records.newestTurn(session, (turn) => turn.boxId === boxId);
    return ran === null ? undefined : { hostId: ran.hostId, boxId };
  }

  private forgetOldDiskImage(sessionId: string): void {
    const { sessionDiskImages } = tenantSchema;
    durableDb(this.ctx.storage, tenantSchema)
      .delete(sessionDiskImages)
      .where(eq(sessionDiskImages.sessionId, sessionId))
      .run();
  }

  private async diskImage(sessionId: string, keptBoxId: string): Promise<DiskImage | null> {
    const { sessionDiskImages } = tenantSchema;
    const stored = durableDb(this.ctx.storage, tenantSchema)
      .select({ image: sessionDiskImages.image })
      .from(sessionDiskImages)
      .where(eq(sessionDiskImages.sessionId, sessionId))
      .get();
    const { disk, boxId } =
      stored === undefined
        ? bootOf(this.records.presentSession(sessionId))
        : { disk: DiskImageSchema.parse(JSON.parse(stored.image)), boxId: keptBoxId };
    if (disk === undefined || boxId !== keptBoxId) return null;
    const objects = await Promise.all(diskImageKeys(disk).map((key) => this.env.RELEASES.head(key)));
    return objects.includes(null) ? null : disk;
  }

  private async dropDisk(
    session: SessionRow,
    turnId: string,
    { hostId, boxId }: { hostId: string; boxId: string },
  ): Promise<PreparedOffer> {
    const requeued = this.records.transaction(() => {
      if (!this.requeue(turnId, session, "Stopped")) return false;
      this.releaseDisk(session.session_id);
      this.storeDiscard(session.session_id, hostId, boxId);
      return true;
    });
    if (requeued) await this.host(hostId).send({ type: "BoxDiscard", sessionId: session.session_id, boxId });
    return { kind: "Withdrawn" };
  }

  private async discardLeftDisk(sessionId: string, movedTo: string): Promise<void> {
    const kept = this.keptDisk(sessionId);
    if (kept !== undefined && kept.hostId !== movedTo) await this.discardBox(sessionId, kept.hostId, kept.boxId);
  }

  private storeDiscard(sessionId: string, hostId: string, boxId: string): void {
    durableDb(this.ctx.storage, tenantSchema)
      .insert(tenantSchema.boxDiscards)
      .values({ sessionId, hostId, boxId })
      .onConflictDoNothing()
      .run();
  }

  private async discardBox(sessionId: string, hostId: string, boxId: string): Promise<void> {
    this.storeDiscard(sessionId, hostId, boxId);
    await this.host(hostId).send({ type: "BoxDiscard", sessionId, boxId });
  }

  private async evictFirst(tenantId: string, session: SessionRow, turn: TurnRow, victims: HeldBox[]): Promise<null> {
    await this.offerAfter(tenantId, session, turn, victims);
    return null;
  }

  private runTurn(
    session: SessionRow,
    send: TurnSend,
    sender: SentBy,
    now: number,
    claim: Claim | null,
  ): TurnRow | SendRefusal {
    const { host_id: hostId, box_id: boxId, box_memory_mib: boxMemoryMib } = session;
    return this.committed(session.session_id, claim, () => {
      if (sender.kind === "Turn") this.recordProgress(sender.sessionId);
      const current = this.records.updateSession(session.session_id, {
        state: "Running",
        hostId,
        boxId,
        boxMemoryMib,
        updatedAt: now,
        details: { name: this.wakeName(this.records.presentSession(session.session_id)) },
      });
      return this.newTurn(current, hostId, boxId, send, now, sender);
    });
  }

  private steerProjection(turnId: string, ended: boolean): (row: typeof tenantSchema.turnSteers.$inferSelect) => Steer {
    return ({ steerId, prompt, createdAt, delivered }) => {
      const state: SteerState = delivered === 1 ? "Delivered" : ended ? "TurnEnded" : "Pending";
      return { steerId, turnId, prompt, state, createdAt };
    };
  }

  private steerRefusal(
    tenantId: string,
    turnId: string,
  ): Extract<SteerSent, { kind: "NotFound" | "NotRunning" }> | null {
    const turn = this.getTurn(tenantId, turnId, this.staleHosts());
    if (turn === null) return { kind: "NotFound" };
    if (turn.state !== "Running" || this.snapshotAsked(turnId)) return { kind: "NotRunning", state: turn.state };
    return null;
  }

  protected async steerTurn(tenantId: string, turnId: string, prompt: string, now: number): Promise<SteerSent> {
    const refusal = this.steerRefusal(tenantId, turnId);
    if (refusal !== null) return refusal;
    const turn = this.presentTurnRow(turnId);
    const session = this.records.presentSession(turn.session_id);
    if (session.harness !== "ClaudeCode")
      return {
        kind: "Unsupported",
        detail: `turn ${turnId} runs ${session.harness}, and only Claude Code takes a steer`,
      };
    if ((await this.ordersOutOf(turn)).length > 0) return { kind: "NotRunning", state: "Running" };
    const hostId = turn.host_id;
    const lined = this.keepsLine(hostId);
    const text = lined ? await this.writePrompt(turnId, { prompt }) : { prompt, promptId: newId() };
    const steerId = text.promptId;
    const late = this.steerRefusal(tenantId, turnId);
    if (late !== null) {
      if (lined) await this.deleteObjects([promptKey(tenantId, turnId, steerId)]);
      return late;
    }
    const running = this.presentTurnRow(turnId);
    if (!lined && !running.takes_steers)
      return {
        kind: "Unsupported",
        detail: `turn ${turnId} runs in a box that takes no steer`,
      };
    this.storeSteer(turnId, steerId, text.prompt, now);
    const order = { type: "TurnSteer" as const, turnId, steerId, prompt };
    const answer = lined ? await this.line.order(hostId, order, Date.now()) : null;
    if (answer === null) await this.pushSteers(hostId, [turnId]);
    const stored = this.steerOf(turnId, steerId);
    const settled = this.getTurn(tenantId, turnId);
    if (stored === null || settled === null) return { kind: "NotFound" };
    const steer = { ...stored, prompt };
    if (steer.state === "TurnEnded") return { kind: "NotRunning", state: settled.state };
    if (steer.state === "Delivered") return { kind: "Sent", steer };
    if (answer?.type === "OrderUnanswered")
      return { kind: "HostSilent", host: await this.hostName(tenantId, hostId), steerId };
    if (answer?.type !== "OrderRefused") return { kind: "Sent", steer };
    this.dropSteer(turnId, steerId);
    this.dropPrompts([promptKey(tenantId, turnId, steerId)]);
    if (answer.reason === "NotRunning") return { kind: "NotRunning", state: "Running" };
    return { kind: "Unsupported", detail: answer.detail };
  }

  private storeSteer(turnId: string, steerId: string, prompt: string, now: number): void {
    const { turnSteers: steers } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const newest = db
      .select({ createdAt: max(steers.createdAt) })
      .from(steers)
      .where(eq(steers.turnId, turnId))
      .get();
    const createdAt = Math.max(now, (newest?.createdAt ?? 0) + 1);
    db.insert(steers).values({ steerId, turnId, prompt, createdAt, delivered: 0 }).run();
  }

  private steerOf(turnId: string, steerId: string): Steer | null {
    const { turnSteers: steers } = tenantSchema;
    const row = durableDb(this.ctx.storage, tenantSchema)
      .select()
      .from(steers)
      .where(and(eq(steers.turnId, turnId), eq(steers.steerId, steerId)))
      .get();
    return row === undefined ? null : this.steerProjection(turnId, hasEnded(this.presentTurnRow(turnId)))(row);
  }

  private dropSteer(turnId: string, steerId: string): void {
    const { turnSteers: steers } = tenantSchema;
    durableDb(this.ctx.storage, tenantSchema)
      .delete(steers)
      .where(and(eq(steers.turnId, turnId), eq(steers.steerId, steerId)))
      .run();
  }

  protected pushSteersOn(hostId: string): Promise<void> {
    const steered = this.inFlightOn(hostId).filter(
      (turn) => turn.state === "Running" && (turn.takes_steers || this.speaksLine(hostId)),
    );
    return this.pushSteers(
      hostId,
      steered.map((turn) => turn.turn_id),
    );
  }

  private async pushSteers(hostId: string, turnIds: string[]): Promise<void> {
    if (turnIds.length === 0) return;
    const { turnSteers: steers } = tenantSchema;
    const pending = durableDb(this.ctx.storage, tenantSchema)
      .select({ turnId: steers.turnId, steerId: steers.steerId, prompt: steers.prompt })
      .from(steers)
      .where(and(inJsonList(steers.turnId, turnIds), eq(steers.delivered, 0)))
      .orderBy(asc(steers.createdAt), asc(steers.steerId))
      .all();
    if (pending.length === 0) return;
    const tenantId = this.tenantName();
    const orders = pending.map(async (steer) => ({
      type: "TurnSteer" as const,
      ...steer,
      prompt: await this.steerText(tenantId, steer),
    }));
    await this.host(hostId).steer(await Promise.all(orders));
  }

  private steerDelivered(turnId: string, steerId: string): void {
    const { turnSteers: steers } = tenantSchema;
    durableDb(this.ctx.storage, tenantSchema)
      .update(steers)
      .set({ delivered: 1 })
      .where(and(eq(steers.turnId, turnId), eq(steers.steerId, steerId), eq(steers.delivered, 0)))
      .run();
  }

  private missedSteers(turnId: string): { missedSteers?: number } {
    const { turnSteers: steers } = tenantSchema;
    const missed = durableDb(this.ctx.storage, tenantSchema)
      .select({ missedSteers: count() })
      .from(steers)
      .where(and(eq(steers.turnId, turnId), eq(steers.delivered, 0)))
      .get();
    return missed === undefined || missed.missedSteers === 0 ? {} : missed;
  }

  private async steerText(tenantId: string, { turnId, steerId, prompt }: Pick<Steer, "turnId" | "steerId" | "prompt">) {
    return (await promptText(this.env.STORE, promptKey(tenantId, turnId, steerId), { prompt })).prompt;
  }

  protected async listSteers({
    tenantId,
    turnId,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
    state,
  }: TenantInput<"listSteers">): Promise<TenantResult<"listSteers">> {
    const turn = this.getTurn(tenantId, turnId);
    if (turn === null) return { steers: this.queuedOwner(turnId) === null ? null : [], nextCursor: null };
    const ended = hasEnded(turn);
    const steerOf = this.steerProjection(turnId, ended);
    const { turnSteers: steers } = tenantSchema;
    const inState =
      state === undefined
        ? undefined
        : state === "Delivered"
          ? eq(steers.delivered, 1)
          : (state === "TurnEnded") === ended
            ? eq(steers.delivered, 0)
            : query`0`;
    const field = orderedBy(order, CREATED_ORDER);
    const page = keyset(order, steers[field], steers.steerId, after);
    const rows = durableDb(this.ctx.storage, tenantSchema)
      .select()
      .from(steers)
      .where(and(eq(steers.turnId, turnId), searched(search, steers.steerId), inState, page.where))
      .orderBy(...page.orderBy)
      .limit(limit + 1)
      .all();
    const { items, nextCursor } = pageOf(rows, limit, order, (row) => ({ id: row.steerId, key: row[field] }), steerOf);
    const shown = items.map(async (steer) => ({ ...steer, prompt: await this.steerText(tenantId, steer) }));
    return { steers: await Promise.all(shown), nextCursor };
  }

  protected async cancelTurn(tenantId: string, turnId: string, cancelledBy: string, now: number): Promise<CancelTurn> {
    const cancelled = this.cancelStored(tenantId, turnId, cancelledBy, now);
    await this.tellHosts();
    const turn = this.getTurn(tenantId, turnId);
    return cancelled.kind === "Cancelled" && turn !== null ? { kind: "Cancelled", turn } : cancelled;
  }

  private cancelStored(tenantId: string, turnId: string, cancelledBy: string, now: number): CancelTurn {
    return this.records.transaction(() => {
      const lined = this.line.turn(turnId);
      if (lined !== null && this.records.session(lined.sessionId) !== null) {
        this.endLine([lined], "Cancelled", `${cancelledBy} cancelled the turn while it waited`, now);
        return { kind: "Cancelled", turn: this.presentTurn(tenantId, turnId) };
      }
      const turn = this.getTurn(tenantId, turnId);
      if (turn === null) return this.cancelQueued(tenantId, turnId, cancelledBy, now);
      if (!this.waitingTurns(turn.sessionId).includes(turnId)) return { kind: "NotWaiting", state: turn.state };
      this.cancelWaiting(turn.sessionId, turnId, "Cancelled", `${cancelledBy} cancelled the turn while it waited`, now);
      const settled = this.sessionRow(turn.sessionId);
      if (settled !== null && this.inFlightTurns(turn.sessionId).length === 0) {
        this.restartStep(turn.sessionId, now);
      }
      const cancelled = this.getTurn(tenantId, turnId);
      if (cancelled === null) throw new Error(`turn ${turnId} vanished while it was cancelled`);
      return { kind: "Cancelled", turn: cancelled };
    });
  }

  private cancelQueued(tenantId: string, turnId: string, cancelledBy: string, now: number): CancelTurn {
    const turn = this.queuedTurn(tenantId, turnId);
    if (turn === null) return { kind: "NotFound" };
    if (turn.state !== "Offered") return { kind: "NotWaiting", state: turn.state };
    const detail = `${cancelledBy} cancelled the turn while it waited`;
    const queued = this.queuedRead(tenantId, turn.sessionId);
    if (queued === null) throw new Error(`queued start ${turn.sessionId} vanished while turn ${turnId} was cancelled`);
    const cancelsStart = queued.turns[0]?.turnId === turnId;
    const ended = cancelsStart ? queued.turns.filter(({ state }) => state === "Offered") : [turn];
    for (const each of ended) this.appendTurnFailed(each.sessionId, each.turnId, "Cancelled", detail, now, false);
    const { queuedStarts, queuedStartSends } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    if (cancelsStart) this.deleteCancelledStart(turn.sessionId, now);
    else {
      this.line.leave(
        this.line.of(turn.sessionId).filter((each) => each.turnId === turnId),
        now,
      );
      db.delete(queuedStartSends).where(eq(queuedStartSends.turnId, turnId)).run();
      const latest = db
        .select({ createdAt: max(queuedStartSends.createdAt) })
        .from(queuedStartSends)
        .where(eq(queuedStartSends.sessionId, queuedStarts.sessionId));
      db.update(queuedStarts)
        .set({ updatedAt: query`coalesce((${latest}), ${queuedStarts.createdAt})` })
        .where(eq(queuedStarts.sessionId, turn.sessionId))
        .run();
    }
    const cancelled = { ...turn, state: "Failed", reason: "Cancelled", detail, failedAt: iso(now), updatedAt: now };
    return { kind: "Cancelled", turn: TurnSchema.parse(cancelled) };
  }

  protected async stopSession(
    tenantId: string,
    sessionId: string,
    cancelledBy: string | null,
    now: number,
  ): Promise<Stop> {
    if (cancelledBy !== null) await this.adoptOrderOf(sessionId);
    const session = this.sessionRow(sessionId);
    if (session === null) return this.dropQueuedStart(tenantId, sessionId, "Stopping", now);
    if (session.state === "Archived") return { kind: "Archived" };
    const [inLine] = this.line.of(sessionId);
    if (cancelledBy === null && inLine !== undefined) return { kind: "InFlight", turnId: inLine.turnId };
    const runs = this.records.runningTurn(this.records.presentSession(sessionId));
    let stopTaken = false;
    if (cancelledBy !== null && runs !== null && this.keepsLine(runs.hostId)) {
      const answer = await this.line.order(runs.hostId, { type: "TurnStop", turnIds: [runs.turnId] }, now);
      if (answer.type === "OrderUnanswered")
        return { kind: "CancelUnspoken", turnId: runs.turnId, host: await this.hostName(tenantId, runs.hostId) };
      stopTaken = answer.type === "OrderTaken";
    }
    const stopped = `${cancelledBy} stopped the session and cancelled the turn while it waited`;
    this.endLine(this.line.of(sessionId), "Cancelled", stopped, now);
    if (session.state === "Stopping") {
      this.retireSession(sessionId, "Stop");
      this.records.updateSession(sessionId, { details: { suspendingBoxId: undefined } });
      if (cancelledBy !== null) {
        const detail = `${cancelledBy} stopped the session and cancelled the turn while it waited for the session to stop`;
        this.records.transaction(() => {
          for (const turnId of this.waitingTurns(sessionId))
            this.cancelWaiting(sessionId, turnId, "Cancelled", detail, now);
        });
      }
      const stoppingOnBox = (): SessionRow | null => {
        const current = this.sessionRow(sessionId);
        return current?.state === "Stopping" && current.box_id === session.box_id && current.host_id === session.host_id
          ? current
          : null;
      };
      const cancels = this.openCancels(this.records.presentSession(sessionId), session.host_id, session.box_id);
      for (const { turnId } of cancels) await this.host(session.host_id).send({ type: "TurnCancel", turnId });
      const evicted = cancels.some(({ details }) => details.failure?.reason === "Evicted");
      if (evicted || stoppingOnBox() === null)
        return { kind: "Stopping", session: this.presentSession(tenantId, sessionId) };
      const pending = this.openRequests(this.records.presentSession(sessionId));
      const live: SnapshotRequest[] = [];
      for (const request of pending) {
        if (this.uploadSecondsLeft(request.createdAt, now) >= 1) {
          live.push(request);
          continue;
        }
        const detail = `the host had not answered snapshot ${request.snapshotId} when its upload URLs expired, so stopping the session again gave it up`;
        this.recordSnapshotFailure(request, "NotAnswered", detail, iso(now));
      }
      if (live.length === 0) {
        await this.stopBox(tenantId, session);
        return { kind: "Stopping", session: this.presentSession(tenantId, sessionId) };
      }
      for (const request of live) {
        const order = await this.snapshotOrder(request, request.createdAt);
        const current = stoppingOnBox();
        if (current === null) return { kind: "Stopping", session: this.presentSession(tenantId, sessionId) };
        if (!this.requestPending(request)) continue;
        await this.host(current.host_id).send(order);
      }
      return { kind: "Stopping", session: this.presentSession(tenantId, sessionId) };
    }
    if (session.state === "Stopped" || session.state === "Failed") {
      const held = session.state === "Stopped" ? this.waitingTurns(sessionId) : [];
      if (held[0] !== undefined && cancelledBy === null) return { kind: "InFlight", turnId: held[0] };
      this.retireSession(sessionId, "Stop");
      const detail = `${cancelledBy} stopped the session and cancelled the turn while it waited for a box`;
      this.records.transaction(() => {
        for (const turnId of held) this.cancelWaiting(sessionId, turnId, "Cancelled", detail, now);
      });
      return { kind: "Stopping", session: this.presentSession(tenantId, sessionId) };
    }
    const running = this.inFlightTurns(sessionId)[0]?.turn_id ?? null;
    if (running !== null) {
      if (cancelledBy === null) return { kind: "InFlight", turnId: running };
      const turn = this.turnRow(running);
      if (turn === null) throw new Error(`turn ${running} is in flight but has no row`);
      const waited = `${cancelledBy} stopped the session and cancelled the turn while it waited for turn ${running}`;
      this.records.transaction(() => {
        for (const turnId of this.waitingTurns(sessionId))
          this.cancelWaiting(sessionId, turnId, "Cancelled", waited, now);
      });
      const detail = `${cancelledBy} stopped the session and cancelled the turn while it was ${turn.state}`;
      await this.failTurn(tenantId, running, "Cancelled", detail, iso(now), "Stopping");
      if (turn.state === "Running" && !stopTaken) {
        await this.host(session.host_id).send({ type: "TurnCancel", turnId: running });
      }
    }
    this.setSessionState(sessionId, "Stopping", now);
    this.retireSession(sessionId, "Stop");
    const stopping = { ...session, state: "Stopping", updated_at: now };
    await this.stopBox(tenantId, stopping);
    return { kind: "Stopping", session: this.presentSession(tenantId, sessionId) };
  }

  private requestPending({ turnId, snapshotId }: SnapshotRequest): boolean {
    const requests = this.records.turn(turnId)?.details.snapshotRequests ?? [];
    return requests.some((request) => request.snapshotId === snapshotId);
  }

  protected retireSession(sessionId: string, _by: "Stop" | "Archive"): void {
    this.records.transaction(() => {
      const { resend, rateLimitWakes } = this.records.presentSession(sessionId).details;
      if (resend === undefined && rateLimitWakes.length === 0) return;
      this.records.updateSession(sessionId, { details: { resend: undefined, rateLimitWakes: [] } });
      this.records.mayRest(sessionId);
    });
  }

  protected async archiveSession(
    tenantId: string,
    sessionId: string,
    now: number,
    by: "Person" | "Lifecycle" = "Person",
  ): Promise<Archive> {
    const session = this.sessionRow(sessionId);
    if (session === null) return this.dropQueuedStart(tenantId, sessionId, "Archived", now);
    if (!["Idle", "Suspended", "Stopped", "Failed", "Archived"].includes(session.state)) {
      return { kind: "NotStopped", state: SessionStateSchema.parse(session.state) };
    }
    const db = durableDb(this.ctx.storage, tenantSchema);
    const detail = "the session was archived while the turn waited for a box, so the turn never ran";
    const kept = this.keptDisk(sessionId);
    const discards = kept === undefined ? [] : [kept];
    if ((session.state === "Idle" || session.state === "Suspended") && kept?.boxId !== session.box_id)
      discards.push({ hostId: session.host_id, boxId: session.box_id });
    const storageKeys = this.records.transaction(() => {
      this.endLine(this.line.of(sessionId), "Cancelled", detail, now);
      for (const turnId of this.waitingTurns(sessionId)) {
        if (this.survivesArchive(turnId)) continue;
        this.cancelWaiting(sessionId, turnId, "Cancelled", detail, now);
      }
      if (by === "Person") this.retireSession(sessionId, "Archive");
      for (const { hostId, boxId } of discards) {
        db.insert(tenantSchema.boxDiscards).values({ sessionId, hostId, boxId }).onConflictDoNothing().run();
      }
      const archived = this.records.presentSession(sessionId);
      const { snapshotFailures } = archived.details;
      const layerKey = this.layerKey(sessionId);
      const keys = [...this.openRequests(archived), ...snapshotFailures, ...archived.details.snapshots]
        .map(({ storageKey }) => storageKey)
        .filter((storageKey) => storageKey !== "" && storageKey !== layerKey);
      const storageKeys = [...new Set(keys)];
      for (const { turnId, state } of this.records.openTurns(archived)) {
        if (state !== "Offered")
          this.records.updateTurn(turnId, { details: { snapshotRequests: [], cancelRequested: false } });
      }
      this.records.updateSession(sessionId, {
        retainedDiskBytes: 0,
        details: { suspendedBox: undefined, snapshots: [], snapshotFailures: [] },
      });
      if (session.state !== "Archived") this.setSessionState(sessionId, "Archived", now);
      this.queueDeletions(storageKeys, now);
      this.queueLegacyPacks(tenantId, storageKeys, now);
      return storageKeys;
    });
    if (storageKeys.length > 0) await ringTenantAlarm(this.ctx.storage, now);
    for (const { hostId, boxId } of discards) await this.host(hostId).send({ type: "BoxDiscard", sessionId, boxId });
    return { kind: "Archived", session: this.presentSession(tenantId, sessionId) };
  }

  protected async takeDueSteps(tenantId: string, now: number, only?: string): Promise<void> {
    const awaiting = this.awaitingSessions();
    const due = this.sessionsOfRing(only)
      .flatMap((session) => {
        const next = this.dueStep(session, awaiting);
        return next === null || next.dueAt > now ? [] : [{ sessionId: session.sessionId, ...next }];
      })
      .sort((a, b) => a.dueAt - b.dueAt);
    for (const { sessionId, step } of due) await this.takeStep(tenantId, sessionId, step, now);
  }

  private async takeStep(tenantId: string, sessionId: string, step: LifecycleStep, now: number): Promise<void> {
    const session = this.records.transaction(() => {
      const current = this.records.session(sessionId);
      const next = current === null ? null : this.dueStep(current, this.awaitingSessions());
      if (current === null || next?.step !== step || next.dueAt > now) return null;
      if (step === "Archive") return toSessionRow(current);
      this.setSessionState(sessionId, "Stopping", now);
      if (step === "Suspend") this.records.updateSession(sessionId, { details: { suspendingBoxId: current.boxId } });
      return toSessionRow(current);
    });
    if (session === null) return;
    if (step === "Archive") {
      await this.archiveSession(tenantId, sessionId, now, "Lifecycle");
      return;
    }
    await this.stopBox(tenantId, session);
  }

  protected async deleteSnapshotObjects(storageKey: string): Promise<void> {
    if (packsPrefixKey(storageKey)) return this.deletePacks(storageKey);
    await this.deleteObjects(await this.objectKeys([{ storageKey }]));
  }

  private discardingHosts(sessionId: string): Set<string> {
    const { boxDiscards } = tenantSchema;
    const rows = durableDb(this.ctx.storage, tenantSchema)
      .select({ hostId: boxDiscards.hostId })
      .from(boxDiscards)
      .where(eq(boxDiscards.sessionId, sessionId))
      .all();
    return new Set(rows.map((row) => row.hostId));
  }

  protected async deleteSession(tenantId: string, sessionId: string, now: number): Promise<SessionDeleted> {
    const owner = this.deleting.get(sessionId);
    if (owner !== undefined) return owner;
    const deleted = this.deleteArchived(tenantId, sessionId, now).finally(() => this.deleting.delete(sessionId));
    this.deleting.set(sessionId, deleted);
    return deleted;
  }

  protected promptFiles(tenantId: string, sessionId: string): string[] {
    const { turnSteers } = tenantSchema;
    const turnIds = this.records.turnIds(sessionId);
    const steers = durableDb(this.ctx.storage, tenantSchema)
      .select({ turnId: turnSteers.turnId, steerId: turnSteers.steerId })
      .from(turnSteers)
      .where(inJsonList(turnSteers.turnId, turnIds))
      .all();
    return [
      ...turnIds.map((turnId) => turnPromptKey(tenantId, turnId)),
      ...steers.map(({ turnId, steerId }) => promptKey(tenantId, turnId, steerId)),
    ];
  }

  protected async deleteTexts(tenantId: string, sessionId: string): Promise<void> {
    const { DB, STORE } = this.env;
    const owner = { tenantId, sessionId };
    const { lineCount, hasOldFiles, storageKeys } = await sessionFiles(DB, owner);
    await this.deleteObjects([...storageKeys, ...this.promptFiles(tenantId, sessionId)]);
    if (hasOldFiles || lineCount < (this.records.session(sessionId)?.lastLineSeq ?? 0))
      await deletePrefix(STORE, transcriptPrefix(tenantId, sessionId));
    await forgetTranscripts(DB, owner);
  }

  private async deleteArchived(tenantId: string, sessionId: string, now: number): Promise<SessionDeleted> {
    if (this.setupBuild(sessionId) !== null) return { kind: "NotStopped", state: "Archived" };
    const archived = await this.archiveSession(tenantId, sessionId, now);
    if (archived.kind !== "Archived") return archived;
    const db = durableDb(this.ctx.storage, tenantSchema);
    await this.deleteTexts(tenantId, sessionId);
    const { wakeTriggers } = tenantSchema;
    const deleted = this.records.transaction(() => {
      const triggered = db
        .select({ triggerId: wakeTriggers.triggerId })
        .from(wakeTriggers)
        .where(eq(wakeTriggers.sessionId, sessionId))
        .all();
      for (const turnId of this.records.session(sessionId)?.details.openTurnIds ?? []) this.forgetFailedTries(turnId);
      this.records.deleteSession(sessionId);
      return triggered;
    });
    return { kind: "Deleted", triggerIds: deleted.map(({ triggerId }) => triggerId) };
  }

  private async collectSnapshots(
    tenantId: string,
    stored: { sessionId: string; snapshotSeq: number },
    now: number,
  ): Promise<void> {
    const session = this.records.session(stored.sessionId);
    const replaced = this.replacedSnapshots(stored.sessionId);
    const layerKey = this.layerKey(stored.sessionId);
    const failed =
      session === null || this.openRequests(session).length > 0
        ? []
        : session.details.snapshotFailures.filter(
            ({ snapshotSeq, storageKey }) =>
              snapshotSeq < stored.snapshotSeq && storageKey !== "" && storageKey !== layerKey,
          );
    const failedKeys = failed.map(({ storageKey }) => storageKey);
    const undeleted = await this.deleteReplaced([...replaced, ...failedKeys]);
    const queued = this.records.transaction(() => {
      this.queueDeletions(undeleted, now);
      return this.queueLegacyPacks(tenantId, replaced, now) || undeleted.length > 0;
    });
    if (queued) await ringTenantAlarm(this.ctx.storage, now);
  }

  private replacedSnapshots(sessionId: string): string[] {
    const { snapshots = [] } = this.records.session(sessionId)?.details ?? {};
    return snapshots.filter(({ replaced }) => replaced === true).map(({ storageKey }) => storageKey);
  }

  private async deleteReplaced(storageKeys: string[]): Promise<string[]> {
    return this.objectKeys(storageKeys.map((storageKey) => ({ storageKey })))
      .then((keys) => this.deleteObjects(keys))
      .then(
        () => [],
        () => storageKeys,
      );
  }

  protected dropPrompts(storageKeys: readonly string[]): void {
    if (storageKeys.length === 0) return;
    this.queueDeletions(storageKeys, Date.now() + PROMPT_KEPT_MS);
    this.lifecycleAlarmDirty = true;
  }

  private queueDeletions(storageKeys: readonly string[], now: number): void {
    const { snapshotDeletions } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    for (const storageKey of storageKeys) {
      db.insert(snapshotDeletions).values({ storageKey, attempts: 0, retryAt: now }).onConflictDoNothing().run();
    }
  }

  private async objectKeys(snapshots: { storageKey: string }[]): Promise<string[]> {
    const keys = [];
    for (const { storageKey } of snapshots) {
      keys.push(storageKey);
      if (!legacySnapshot(storageKey)) continue;
      const parts = await draftPartObjects(this.env.STORE, storageKey);
      keys.push(packListKey(storageKey), draftKey(storageKey), ...parts.map(({ key }) => key), indexKey(storageKey));
    }
    return keys;
  }

  private queueLegacyPacks(tenantId: string, removed: readonly string[], now: number): boolean {
    if (!removed.some(legacySnapshot)) return false;
    this.queueDeletions([packsPrefix(tenantId)], now);
    return true;
  }

  private async deletePacks(prefix: string): Promise<void> {
    if (this.records.holdsSnapshotUnder(LEGACY_SNAPSHOT_PATH)) return;
    await deletePrefix(this.env.STORE, prefix);
  }

  protected async deleteObjects(keys: string[]): Promise<void> {
    for (let start = 0; start < keys.length; start += STORE_DELETE_BATCH) {
      await this.env.STORE.delete(keys.slice(start, start + STORE_DELETE_BATCH));
    }
  }

  private snapshotOrTeardown(
    sessionId: string,
    boxId: string,
    turn: TurnRecord,
  ): Extract<BoxOrder, { type: "BoxTeardown" | "BoxSuspend" }> | "Snapshot" | null {
    const session = this.records.presentSession(sessionId);
    if (this.openRequests(session).length > 0) return null;
    if (!snapshotHeld(session, turn)) return "Snapshot";
    return this.suspending({ session_id: sessionId, box_id: boxId })
      ? { type: "BoxSuspend", sessionId, boxId }
      : { type: "BoxTeardown", sessionId, boxId };
  }

  private async stopBox(
    tenantId: string,
    session: Pick<SessionRow, "session_id" | "host_id" | "box_id">,
  ): Promise<void> {
    const latest = this.lastRanTurn(session.session_id);
    if (latest === null) {
      this.setSessionState(session.session_id, "Stopped", Date.now());
      return this.evictionSettled(tenantId, session.session_id);
    }
    const order = this.snapshotOrTeardown(session.session_id, session.box_id, latest);
    if (order === null) return;
    if (order === "Snapshot") return this.requestSnapshot(tenantId, session, latest.turnId);
    await this.host(session.host_id).send(order);
  }

  private async boxSuspended(
    tenantId: string,
    hostId: string,
    message: Extract<HostMessage, { type: "BoxSuspended" }>,
  ): Promise<Refused | null> {
    const session = this.sessionRow(message.sessionId);
    if (session === null || session.host_id !== hostId || session.box_id !== message.boxId) {
      return refused(
        `host ${hostId} answered BoxSuspended for box ${message.boxId} of session ${message.sessionId} of tenant ${tenantId}, which is not its current box on that host`,
      );
    }
    if (session.state === "Archived") return null;
    if (session.state === "Suspended") {
      await this.evictionSettled(tenantId, session.session_id);
      return null;
    }
    if (session.state !== "Idle" && session.state !== "Stopping") {
      return refused(
        `host ${hostId} answered BoxSuspended for box ${message.boxId} while session ${message.sessionId} was ${session.state}`,
      );
    }
    const now = Date.now();
    this.records.transaction(() => {
      this.forgetHeldBox(hostId, session.session_id);
      this.records.updateSession(session.session_id, {
        retainedDiskBytes: message.diskBytes,
        details: { suspendedBox: { boxId: message.boxId, retainedAt: now, lastUsedAt: now } },
      });
      this.setSessionState(session.session_id, "Suspended", now);
    });
    await this.evictionSettled(tenantId, session.session_id);
    return null;
  }

  private async suspendedDiskEvicted(
    tenantId: string,
    hostId: string,
    message: Extract<HostMessage, { type: "SuspendedDiskEvicted" }>,
  ): Promise<Refused | null> {
    const session = this.sessionRow(message.sessionId);
    if (session === null || session.host_id !== hostId || session.box_id !== message.boxId) {
      return refused(
        `host ${hostId} evicted box ${message.boxId} of session ${message.sessionId} of tenant ${tenantId}, which is not its current box on that host`,
      );
    }
    if (session.state === "Archived" || session.state === "Stopped") return null;
    const retained = session.details.suspendedBox?.boxId === message.boxId;
    if (session.state !== "Suspended" && (session.state !== "Stopping" || !retained)) {
      return refused(
        `host ${hostId} evicted box ${message.boxId} while session ${message.sessionId} was ${session.state}`,
      );
    }
    const now = Date.now();
    this.records.transaction(() => {
      this.releaseDisk(session.session_id);
      this.setSessionState(session.session_id, "Stopped", now);
    });
    await this.evictionSettled(tenantId, session.session_id);
    return null;
  }

  private async teardownAnswer(
    tenantId: string,
    hostId: string,
    message: Extract<HostMessage, { type: "BoxGone" | "BoxTeardownFailed" }>,
  ): Promise<Refused | null> {
    const { boxDiscards } = tenantSchema;
    if (message.type === "BoxGone") {
      this.forgetHeldBox(hostId, message.sessionId);
      this.releaseRoom(hostId, "PoolExhausted");
    }
    const discarded =
      message.type === "BoxGone" &&
      durableDb(this.ctx.storage, tenantSchema)
        .delete(boxDiscards)
        .where(
          and(
            eq(boxDiscards.sessionId, message.sessionId),
            eq(boxDiscards.hostId, hostId),
            eq(boxDiscards.boxId, message.boxId),
          ),
        )
        .returning({ sessionId: boxDiscards.sessionId })
        .all().length > 0;
    if (discarded) {
      if (this.records.session(message.sessionId)?.details.suspendedBox?.boxId === message.boxId)
        this.releaseDisk(message.sessionId);
      await this.offerHeld(tenantId, [message.sessionId]);
    }
    const session = this.sessionRow(message.sessionId);
    const asked =
      session !== null &&
      (discarded ||
        (session.box_id === message.boxId ? session.host_id === hostId : this.ranBox(session, message.boxId, hostId)));
    if (session === null || !asked) {
      return refused(
        `host ${hostId} answered the teardown of box ${message.boxId} of session ${message.sessionId} of tenant ${tenantId}, which it was not asked for`,
      );
    }

    if (message.type === "BoxGone") {
      for (const turn of this.records.openTurns(this.records.presentSession(session.session_id))) {
        if (turn.boxId === message.boxId) this.records.updateTurn(turn.turnId, { details: { cancelRequested: false } });
      }
    }
    if (message.type === "BoxGone") {
      const held = ["Starting", "Running", "Idle", "Stopping", "Suspended"].includes(session.state);
      if (held && session.box_id === message.boxId) await this.boxGone(tenantId, hostId, session);
      else await this.roomAvailable(tenantId, hostId, true, false);
      return null;
    }
    if (session.box_id !== message.boxId || session.state !== "Stopping") return null;
    this.recordStopFailure(session.session_id, message.reason, message.detail, message.failedAt);
    await this.returnToIdle(tenantId, session.session_id);
    return null;
  }

  private boxSnapshotRequests(sessionId: string, boxId: string): SnapshotRequest[] {
    return this.openRequests(this.records.presentSession(sessionId)).filter((request) => request.boxId === boxId);
  }

  private async boxGone(tenantId: string, hostId: string, session: SessionRow): Promise<void> {
    const [offered] = this.inFlightTurns(session.session_id);
    if (
      offered?.state === "Offered" &&
      offered.box_id === session.box_id &&
      offered.offer_sent === 1 &&
      this.boxUnborn(offered)
    )
      return;
    await this.adoptOrderOf(session.session_id);
    const requests = this.boxSnapshotRequests(session.session_id, session.box_id);
    const unasked = this.inFlightTurns(session.session_id).filter(
      (turn) =>
        turn.state === "Running" && turn.box_id === session.box_id && turn.details.snapshotRequests.length === 0,
    );
    const now = Date.now();
    if (requests.length > 0 || unasked.length > 0) {
      const host = await this.hostName(tenantId, hostId);
      const detail = `host ${host} answered BoxGone for box ${session.box_id} while the session was ${session.state}, so the box and the work it held since the last snapshot are gone`;
      await this.snapshotsGone(tenantId, requests, detail, "Stopped", now);
      for (const { turn_id: turnId } of unasked)
        await this.failTurn(tenantId, turnId, "BoxLost", `${detail}; send the turn again`, iso(now), "Stopped");
    }
    const current = this.sessionRow(session.session_id);
    if (current?.box_id !== session.box_id || current.host_id !== hostId || current.state === "Archived") return;
    const requeued = this.records.transaction(() => {
      const reoffered = this.inFlightTurns(session.session_id).filter(
        (turn) =>
          turn.state === "Offered" &&
          turn.offer_sent === 1 &&
          turn.host_id === hostId &&
          turn.box_id === session.box_id,
      );
      for (const turn of reoffered) this.records.updateTurn(turn.turn_id, { phase: "Waiting", unheldHeartbeats: 0 });
      if (this.records.presentSession(session.session_id).details.suspendedBox?.boxId === session.box_id)
        this.releaseDisk(session.session_id);
      if (current.state !== "Stopped") this.setSessionState(session.session_id, "Stopped", now);
      return reoffered.length > 0;
    });
    if (requeued) await this.wakeDiskShort(tenantId, [current.box_disk_mib]);
    await this.evictionSettled(tenantId, session.session_id);
  }

  private async snapshotsGone(
    tenantId: string,
    requests: SnapshotRequest[],
    detail: string,
    sessionState: "Idle" | "Stopped",
    now: number,
  ): Promise<void> {
    for (const request of requests) {
      if (!this.recordSnapshotFailure(request, "BoxNotFound", detail, iso(now))) continue;
      await this.snapshotNotStored(tenantId, request, detail, sessionState);
      const session = this.sessionRow(request.sessionId);
      if (session === null) continue;
      if (session.state === "Stopping" && sessionState === "Idle")
        await this.returnToIdle(tenantId, session.session_id);
    }
  }

  private ranBox(session: SessionRow, boxId: string, hostId: string): boolean {
    const ran = this.records.turnHistory(session.session_id, {
      from: session.details.newestTurnId,
      where: (turn) => and(eq(turn.boxId, boxId), eq(turn.hostId, hostId)),
      limit: 1,
    });
    return ran.length > 0;
  }

  private recordStopFailure(sessionId: string, reason: StopFailure["reason"], detail: string, failedAt: string): void {
    const { stopFailures } = this.records.presentSession(sessionId).details;
    const failure = { stopFailureId: newId(), reason, detail, failedAt, createdAt: Date.now() };
    this.records.updateSession(sessionId, { details: { stopFailures: [...stopFailures, failure] } });
  }

  private async returnToIdle(tenantId: string, sessionId: string): Promise<void> {
    this.records.transaction(() => {
      const retained = this.records.presentSession(sessionId).details.suspendedBox !== undefined;
      this.setSessionState(sessionId, retained ? "Suspended" : "Idle", Date.now());
      this.records.updateSession(sessionId, { details: { due: undefined } });
    });
    await this.host(this.records.presentSession(sessionId).hostId).raiseWake();
    await this.evictionSettled(tenantId, sessionId);
  }

  protected async readSession(tenantId: string, sessionId: string): Promise<Session | null> {
    return this.getSession(tenantId, sessionId, this.staleHosts());
  }

  protected readBulkSessions(tenantId: string, sessionIds: string[]): Session[] {
    const stale = this.staleHosts();
    const placed = new Map(this.records.sessions(sessionIds).map((session) => [session.sessionId, session]));
    const found: Session[] = [];
    for (const sessionId of new Set(sessionIds)) {
      const held = placed.get(sessionId);
      const session =
        held === undefined
          ? this.queuedRead(tenantId, sessionId)?.session
          : toSession(tenantId, this.sessionView(held), stale);
      if (session !== undefined) found.push(session);
    }
    return found;
  }

  private sessionView(session: SessionRecord, running = this.records.runningTurn(session)): SessionView {
    const lastTurn = this.presentTurnRow(session.lastTurnId);
    return {
      session: withBoot(session, running),
      lastTurn,
      usedMib: this.usedMib(lastTurn),
      updatedAt: seenAt(session, running),
    };
  }

  private getSession(tenantId: string, sessionId: string, stale: StaleHosts = NONE_STALE): Session | null {
    const session = this.records.session(sessionId) ?? this.records.sessionNamed(sessionId);
    if (session !== null) return toSession(tenantId, this.sessionView(session), stale);
    const queuedId = this.queuesStart(sessionId) ? sessionId : this.queuedNamed(sessionId);
    return queuedId === null ? null : (this.queuedRead(tenantId, queuedId, stale)?.session ?? null);
  }

  protected listSessionStatuses({
    tenantId,
    ...filter
  }: TenantInput<"listSessionStatuses">): TenantResult<"listSessionStatuses"> {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const stale = this.staleHosts();
    const queued = queuedStartIds(db, filter).map((sessionId) => {
      const read = this.queuedRead(tenantId, sessionId, stale);
      if (read === null) throw new Error(`queued start ${sessionId} vanished while its status was read`);
      return queuedStatus(read);
    });
    const listed = [...placedStatuses(db, filter, stale), ...queued].sort(
      (a, b) => b.createdAt - a.createdAt || (a.status.sessionId < b.status.sessionId ? 1 : -1),
    );
    const items = listed.slice(0, filter.limit);
    const last = listed.length > filter.limit ? items.at(-1) : undefined;
    return {
      items: items.map(({ status }) => status),
      nextCursor: last === undefined ? null : `${last.createdAt}:${last.status.sessionId}`,
    };
  }

  protected listSessions(tenantId: string, filter: SessionFilter): TenantResult<"listSessions"> {
    const order = filter.order ?? "UpdatedDescending";
    const byName = order.startsWith("Name");
    const byCreated = order.startsWith("Created");
    const ascending = order.endsWith("Ascending");
    const queuedStarts = alias(tenantSchema.queuedStarts, "q");
    const { sessionRecords } = tenantSchema;
    const column = byCreated ? sessionRecords.createdAt : sessionRecords.updatedAt;
    const placedOrder = byName ? [sessionRecords.sessionId] : [column, sessionRecords.sessionId];
    const none = query`0`;
    const queuedName = query<string | null>`json_extract(${queuedStarts.input}, '$.name')`;
    const queuedColumn = byName
      ? query<string>`coalesce(${queuedName}, '~')`
      : byCreated
        ? queuedStarts.createdAt
        : queuedStarts.updatedAt;
    const orderBy = ascending ? asc : desc;
    const cursor =
      filter.after === undefined ? null : (byName ? /^([a-z]+ [a-z]+|~):(.+)$/ : /^(\d+):(.+)$/).exec(filter.after);
    if (filter.after !== undefined && (cursor?.[1] === undefined || cursor[2] === undefined)) {
      return { sessions: null, nextCursor: null, total: null };
    }
    const cursorKey = cursor === null ? null : byName ? cursor[1] : Number(cursor[1]);
    const seek = ascending ? gt : lt;
    const namedSeek = (name: string, sessionId: string): SQL | undefined => {
      if (name === "~") return seek(sessionRecords.sessionId, sessionId);
      return ascending ? undefined : none;
    };
    const placedSeek =
      cursor === null
        ? undefined
        : byName
          ? namedSeek(cursor[1] ?? "", cursor[2] ?? "")
          : seek(query`(${column}, ${sessionRecords.sessionId})`, query`(${cursorKey}, ${cursor[2]})`);
    const queuedSeek =
      cursor === null
        ? undefined
        : seek(query`(${queuedColumn}, ${queuedStarts.sessionId})`, query`(${cursorKey}, ${cursor[2]})`);

    const db = durableDb(this.ctx.storage, tenantSchema);
    const state = filter.state;
    const host = filter.hostId;
    const lastTurn = filter.lastTurnBefore;
    const trigger = filter.triggerId;
    const persona = filter.personaId;
    const startedAfter = filter.startedAfter;
    const startedBefore = filter.startedBefore;
    const title = filter.title?.toLowerCase();
    const harness = filter.harness;
    const search = filter.search?.toLowerCase();
    const { prebuildRecords } = tenantSchema;
    const unbuilt = notExists(
      db
        .select({ sessionId: prebuildRecords.sessionId })
        .from(prebuildRecords)
        .where(eq(prebuildRecords.sessionId, sessionRecords.sessionId)),
    );
    const stale = this.staleHosts();
    const matches = (session: SessionRecord): boolean => {
      const { details } = session;
      const shown =
        UNKNOWN_SESSION_STATES.includes(session.state) && stale.has(session.hostId) ? "Unknown" : session.state;
      const titled = (text: string): boolean =>
        [details.name, details.issue?.title].some((held) => held?.toLowerCase().includes(text));
      return (
        (state === undefined || shown === state) &&
        (host === undefined || session.hostId === host) &&
        (lastTurn === undefined || this.presentTurnRow(session.lastTurnId).updated_at <= lastTurn) &&
        (filter.tags ?? []).every((tag) => details.tags.includes(tag)) &&
        (trigger === undefined || details.trigger?.triggerId === trigger) &&
        (persona === undefined || session.personaId === persona) &&
        (startedAfter === undefined || session.createdAt >= startedAfter) &&
        (startedBefore === undefined || session.createdAt <= startedBefore) &&
        (title === undefined || titled(title)) &&
        (harness === undefined || session.harness === harness) &&
        (search === undefined || titled(search))
      );
    };
    const inDetails = (path: string): SQL => query`json_extract(${sessionRecords.details}, ${path})`;
    const titledIn = (text: string): SQL => query`(instr(lower(coalesce(${inDetails("$.name")}, '')), ${text}) > 0
      or instr(lower(coalesce(${inDetails("$.issue.title")}, '')), ${text}) > 0)`;
    const { sessionRecordTags } = tenantSchema;
    const tagged = (filter.tags ?? []).map((tag) =>
      inArray(
        sessionRecords.sessionId,
        db
          .select({ sessionId: sessionRecordTags.sessionId })
          .from(sessionRecordTags)
          .where(eq(sessionRecordTags.tag, tag)),
      ),
    );
    const closedWhere = and(
      query`${sessionRecords.isOpen} = 0`,
      state === undefined || state === "Archived" ? undefined : none,
      host === undefined ? undefined : eq(sessionRecords.hostId, host),
      lastTurn === undefined ? undefined : lte(sessionRecords.lastTurnAt, lastTurn),
      ...tagged,
      unbuilt,
      trigger === undefined ? undefined : eq(inDetails("$.trigger.triggerId"), trigger),
      persona === undefined ? undefined : eq(sessionRecords.personaId, persona),
      startedAfter === undefined ? undefined : gte(sessionRecords.createdAt, startedAfter),
      startedBefore === undefined ? undefined : lte(sessionRecords.createdAt, startedBefore),
      title === undefined ? undefined : titledIn(title),
      harness === undefined ? undefined : eq(sessionRecords.harness, harness),
      search === undefined ? undefined : titledIn(search),
    );
    const includeQueued = host === undefined && (state === undefined || state === "Queued");
    const queuedTags = db
      .select({ value: query<string>`value` })
      .from(query`json_each(${queuedStarts.input}, '$.tags')`);
    const queuedTitle = query<string>`lower(coalesce(json_extract(${queuedStarts.input}, '$.issue.title'), ''))`;
    const queuedTitled = (text: string): SQL =>
      query`(instr(coalesce(${queuedName}, ''), ${text}) > 0 or instr(${queuedTitle}, ${text}) > 0)`;
    const queuedWhere = and(
      lastTurn === undefined ? undefined : lte(queuedStarts.updatedAt, lastTurn),
      ...(filter.tags ?? []).map((tag) => inArray(query`${tag}`, queuedTags)),
      trigger === undefined
        ? undefined
        : eq(query`json_extract(${queuedStarts.input}, '$.input.startedBy.triggerId')`, trigger),
      persona === undefined
        ? undefined
        : eq(query`json_extract(${queuedStarts.input}, '$.input.start.personaId')`, persona),
      startedAfter === undefined ? undefined : gte(queuedStarts.createdAt, startedAfter),
      startedBefore === undefined ? undefined : lte(queuedStarts.createdAt, startedBefore),
      title === undefined ? undefined : queuedTitled(title),
      harness === undefined ? undefined : eq(query`json_extract(${queuedStarts.input}, '$.input.harness')`, harness),
      search === undefined ? undefined : queuedTitled(search),
    );

    const open = this.records.found(and(query`${sessionRecords.isOpen} = 1`, unbuilt)).filter(matches);
    const closed = this.records.found(
      and(closedWhere, placedSeek),
      placedOrder.map((each) => orderBy(each)),
      filter.limit + 1,
    );
    const queued = includeQueued
      ? db
          .select({ sessionId: queuedStarts.sessionId })
          .from(queuedStarts)
          .where(and(queuedWhere, queuedSeek))
          .orderBy(orderBy(queuedColumn), orderBy(queuedStarts.sessionId))
          .limit(filter.limit + 1)
          .all()
          .map(({ sessionId }) => {
            const queued = this.queuedRead(tenantId, sessionId);
            if (queued === null) throw new Error(`queued start ${sessionId} vanished while it was listed`);
            const { session } = queued;
            return { ...session, read: () => session };
          })
      : [];
    const countAll = (): number => {
      const closedCount = db.select({ total: count() }).from(sessionRecords).where(closedWhere);
      const queuedCount = db.select({ total: count() }).from(queuedStarts).where(queuedWhere);
      const counted = db
        .select({ total: query<number>`${closedCount} + ${includeQueued ? queuedCount : 0}` })
        .from(singleRow)
        .get();
      if (counted === undefined) throw new Error("session count query returned no result");
      return counted.total + open.length;
    };
    const total = filter.withTotal === false ? null : countAll();

    const key = (session: Listed): string | number =>
      byName ? (session.name ?? "~") : byCreated ? session.createdAt : session.updatedAt;
    const compare = (left: [string | number, string], right: [string | number, string]): number => {
      const [leftKey, leftId] = left;
      const [rightKey, rightId] = right;
      if (leftKey === rightKey && leftId === rightId) return 0;
      const comparison = leftKey === rightKey ? (leftId < rightId ? -1 : 1) : leftKey < rightKey ? -1 : 1;
      return ascending ? comparison : -comparison;
    };
    const placed = [...open, ...closed].map((session): Listed => {
      const { sessionId, createdAt } = session;
      const running = this.records.runningTurn(session);
      const read = () => toSession(tenantId, this.sessionView(session, running), stale);
      return { sessionId, name: liveName(session), createdAt, updatedAt: seenAt(session, running), read };
    });
    const page = [...placed, ...queued]
      .filter(
        (session) =>
          cursorKey === null ||
          cursorKey === undefined ||
          compare([key(session), session.sessionId], [cursorKey, cursor?.[2] ?? ""]) > 0,
      )
      .sort((a, b) => compare([key(a), a.sessionId], [key(b), b.sessionId]));
    const rows = page.slice(0, filter.limit);
    const boundary = rows.at(-1);
    const nextCursor =
      page.length > filter.limit && boundary !== undefined ? `${key(boundary)}:${boundary.sessionId}` : null;
    return { sessions: rows.map(({ read }) => SessionSummarySchema.parse(read())), nextCursor, total };
  }

  protected startTags(_startedBy: SessionStartedBy, tags: string[]): string[] {
    return tags;
  }

  private tagSession(tenantId: string, sessionId: string, tags: string[], now: number): Session {
    this.records.updateSession(sessionId, { updatedAt: now, details: { tags: [...new Set(tags)].sort() } });
    return this.presentSession(tenantId, sessionId);
  }

  protected setBulkSessionTags({
    tenantId,
    sessionIds,
    tags,
    now,
  }: TenantInput<"setBulkSessionTags">): TenantResult<"setBulkSessionTags"> {
    const ids = [...new Set(sessionIds)];
    return this.records.transaction(() => {
      const states = new Map(this.records.sessions(ids).map(({ sessionId, state }) => [sessionId, state]));
      return {
        results: ids.map((sessionId) => {
          const state = states.get(sessionId);
          if (state === undefined) return { sessionId, tagged: { kind: "NotFound" } };
          if (state === "Archived") return { sessionId, tagged: { kind: "Archived" } };
          return { sessionId, tagged: { kind: "Tagged", session: this.tagSession(tenantId, sessionId, tags, now) } };
        }),
      };
    });
  }

  protected patchSessionTags(tenantId: string, sessionId: string, patch: SessionTagsPatch, now: number): PatchTags {
    const session = this.records.session(sessionId);
    if (session === null) return { kind: "NotFound" };
    const removed = new Set(patch.remove ?? []);
    const kept = session.details.tags.filter((tag) => !removed.has(tag));
    const tags = [...new Set([...kept, ...(patch.add ?? [])])];
    if (tags.length > SESSION_TAG_LIMIT) return { kind: "TagsOverLimit", tagCount: tags.length };
    return { kind: "Tagged", session: this.tagSession(tenantId, sessionId, tags, now) };
  }

  protected async patchSession({
    tenantId,
    sessionId,
    patch: { boxMemoryMib },
  }: TenantInput<"patchSession">): Promise<PatchSession> {
    const checked = this.sessionOrStart(sessionId);
    const refused =
      checked !== null && this.waitsForBox(checked) ? await this.nextBoxRefusal(tenantId, checked, boxMemoryMib) : null;
    const refusal = this.records.transaction((): Exclude<PatchSession, { kind: "Patched" }> | null => {
      const session = this.sessionOrStart(sessionId);
      if (session === null || this.deleting.has(sessionId)) return { kind: "NotFound" };
      if (session.state === "Failed") return { kind: "NotPatchable", state: "Failed" };
      if (refused !== null && this.waitsForBox(session)) return refused;
      if (this.records.session(sessionId) !== null) {
        this.records.updateSession(sessionId, { nextBox: toNextBox({ memoryMib: boxMemoryMib }) });
        return null;
      }
      const { queuedStarts } = tenantSchema;
      durableDb(this.ctx.storage, tenantSchema)
        .update(queuedStarts)
        .set({ input: query`json_set(${queuedStarts.input}, '$.box.boxMemoryMib', ${boxMemoryMib})` })
        .where(eq(queuedStarts.sessionId, sessionId))
        .run();
      return null;
    });
    if (refusal !== null) return refusal;
    await this.offerHeld(tenantId, [sessionId], { ...newDrain(), failsWaiting: false });
    return { kind: "Patched", session: this.presentSession(tenantId, sessionId) };
  }

  private waitsForBox({ session_id, state }: SessionRow): boolean {
    return isCold(state) && this.waitingHeads([session_id]).length > 0;
  }

  private async nextBoxRefusal(
    tenantId: string,
    session: SessionRow,
    boxMemoryMib: number,
  ): Promise<{ kind: "NeverPlaceable"; cause: NeverPlaceableCause } | ReleaseUnreadable | null> {
    const { harness } = session;
    const image = await this.imageAvailability(harness, this.bootEntry(harness).harnessVersion, Date.now());
    if (image.kind === "ReleaseUnreadable") return image;
    const hosts = await this.hostRecords(tenantId, harness);
    const box = { boxMemoryMib, boxDiskMib: session.box_disk_mib };
    const cause = neverPlaceable(hosts, this.listHostUsage(tenantId), image.image, box);
    return cause === null ? null : { kind: "NeverPlaceable", cause };
  }

  protected async listTurns({
    tenantId,
    sessionId,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
    state,
  }: TenantInput<"listTurns">): Promise<TenantResult<"listTurns">> {
    const field = orderedBy(order, TIMESTAMP_ORDER);
    const session = this.records.session(sessionId);
    if (session === null) {
      const queued = this.queuedRead(tenantId, sessionId, this.staleHosts());
      if (queued === null) return { turns: null, nextCursor: null };
      const listed = queued.turns.filter(
        (turn) => (state === undefined || turn.state === state) && textMatches(search, turn.turnId),
      );
      const { items, nextCursor } = pageItems(listed, { order, limit, after }, (turn) => ({
        id: turn.turnId,
        key: turn[field],
      }));
      return { turns: items.map(turnSummary), nextCursor };
    }
    const stale = this.staleHosts();
    const { newestTurnId } = this.records.presentSession(sessionId).details;
    const position = after === undefined ? null : cursorPosition(after, order);
    const newestFirst = order === "CreatedDescending";
    const listed = this.records.turnHistory(sessionId, {
      from: newestFirst && position !== null ? this.records.turn(position.id)?.details.previousTurnId : newestTurnId,
      where: (turn) => {
        const unknown = and(inJsonList(turn.state, IN_FLIGHT), inJsonList(turn.hostId, [...stale.keys()]));
        const shown = query<string>`CASE WHEN ${unknown} THEN 'Unknown' ELSE ${turn.state} END`;
        return and(
          state === undefined ? undefined : eq(shown, state),
          searched(search, turn.turnId),
          newestFirst ? undefined : keyset(order, turn[field], turn.turnId, after).where,
        );
      },
      orderBy: (turn) => (newestFirst ? [] : keyset(order, turn[field], turn.turnId, after).orderBy),
      limit: limit + 1,
    });
    const { items: rows, nextCursor } = pageOf(
      listed,
      limit,
      order,
      (turn) => ({ id: turn.turnId, key: turn[field] }),
      (turn) => this.turnOf(turn),
    );
    const items = await Promise.all(
      rows.map(async (row) =>
        turnSummary(
          this.shownTurn(tenantId, { ...row, line_count: await this.lineCount(tenantId, row) }, session, stale),
        ),
      ),
    );
    const atNewest = newestFirst ? after === undefined : nextCursor === null;
    const lined = atNewest ? this.linedTurns(tenantId, sessionId, stale) : [];
    const waiting = lined
      .filter((turn) => (state === undefined || turn.state === state) && textMatches(search, turn.turnId))
      .map(turnSummary);
    return { turns: newestFirst ? [...waiting.toReversed(), ...items] : [...items, ...waiting], nextCursor };
  }

  protected async readTurn(tenantId: string, turnId: string): Promise<Turn | null> {
    const row = this.turnRow(turnId);
    if (row === null) return this.readWaiting(tenantId, turnId);
    const session = this.records.presentSession(row.session_id);
    const shown = { ...row, line_count: await this.lineCount(tenantId, row) };
    return this.shownTurn(tenantId, shown, session, this.staleHosts());
  }

  private async readWaiting(tenantId: string, turnId: string): Promise<Turn | null> {
    const turn = this.queuedTurn(tenantId, turnId);
    const lined = this.line.turn(turnId);
    if (turn === null || lined === null) return turn;
    const now = Date.now();
    const { hostId } = lined;
    const read = await this.line.order(hostId, { type: "LineRead", turnIds: [turnId] }, now);
    if (this.turnRow(turnId) !== null) return this.readTurn(tenantId, turnId);
    const waiting = read.type === "LineTurns" ? read.waiting.find((each) => each.turnId === turnId) : undefined;
    if (waiting !== undefined) return { ...turn, prompt: waiting.prompt, goal: waiting.goal };
    const prompt = `This prompt waits on host ${await this.hostName(tenantId, hostId)}, which doesn't answer now`;
    const heardAt = this.hostHeadroom(hostId)?.heard_at ?? now;
    return TurnSchema.parse({ ...turn, prompt, ...inFlightState("Offered", hostId, new Map([[hostId, heardAt]])) });
  }

  private usedMib({ reserved_mib, created_at, turn_id }: TurnRow): number | undefined {
    if (reserved_mib === undefined) return undefined;
    return usedMibOf(durableDb(this.ctx.storage, tenantSchema), { createdAt: created_at, turnId: turn_id });
  }

  private shownTurn(tenantId: string, row: TurnRow, session: SessionRecord, stale: StaleHosts): Turn {
    return toTurn(tenantId, row, session, stale, this.usedMib(row));
  }

  private presentTurn(tenantId: string, turnId: string): Turn {
    const turn = this.getTurn(tenantId, turnId);
    if (turn === null) throw new Error(`turn ${turnId} vanished while it was read back`);
    return turn;
  }

  private getTurn(tenantId: string, turnId: string, stale: StaleHosts = NONE_STALE): Turn | null {
    const row = this.turnRow(turnId);
    return row === null ? null : this.shownTurn(tenantId, row, this.records.presentSession(row.session_id), stale);
  }

  private staleHosts(): StaleHosts {
    const { hostReports } = tenantSchema;
    const rows = durableDb(this.ctx.storage, tenantSchema)
      .select({ hostId: hostReports.hostId, heardAt: hostReports.heardAt })
      .from(hostReports)
      .where(eq(online(), 0))
      .all();
    return new Map(rows.map((row) => [row.hostId, row.heardAt]));
  }

  protected async getTurnFailure(tenantId: string, turnId: string): Promise<TurnFailure | null> {
    const turn = this.records.turn(turnId);
    if (turn?.details.failure === undefined) return null;
    const { sessionId, details } = turn;
    const { reason, detail, failedAt, createdAt } = details.failure ?? {};
    const resend = this.records.presentSession(sessionId).details.resend;
    return TurnFailureSchema.parse({
      turnId,
      sessionId,
      tenantId,
      reason,
      detail,
      failedAt,
      createdAt,
      ...(resend?.turnId === turnId ? { resendAt: resend.resendAt } : {}),
    });
  }

  protected listStopFailures({
    tenantId,
    sessionId,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
    reason,
  }: TenantInput<"listStopFailures">): TenantResult<"listStopFailures"> {
    const session = this.records.session(sessionId);
    if (session === null) return { failures: this.queuesStart(sessionId) ? [] : null, nextCursor: null };
    const listed = session.details.stopFailures.filter(
      (failure) => textMatches(search, failure.detail) && (reason === undefined || failure.reason === reason),
    );
    const field = orderedBy(order, CREATED_ORDER);
    const { items: failures, nextCursor } = pageItems(listed, { order, limit, after }, (failure) => ({
      id: failure.stopFailureId,
      key: failure[field],
    }));
    const items = failures.map((failure) => StopFailureSchema.parse({ ...failure, sessionId, tenantId }));
    return { failures: items, nextCursor };
  }

  protected listSnapshots({
    tenantId,
    sessionId,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
    turnId,
  }: TenantInput<"listSnapshots">): TenantResult<"listSnapshots"> {
    const session = this.records.session(sessionId);
    if (session === null) return { snapshots: this.queuesStart(sessionId) ? [] : null, nextCursor: null };
    const outcomes = heldSnapshots(session)
      .map((snapshot) => toSnapshot(tenantId, sessionId, snapshot))
      .filter(
        (snapshot) =>
          textMatches(search, snapshot.snapshotId, snapshot.turnId) &&
          (turnId === undefined || snapshot.turnId === turnId),
      );
    const field = orderedBy(order, TIMESTAMP_ORDER);
    const { items, nextCursor } = pageItems(outcomes, { order, limit, after }, (snapshot) => ({
      id: snapshot.snapshotId,
      key: snapshot[field],
    }));
    return { snapshots: items, nextCursor };
  }

  protected listCredentialHandovers({
    tenantId,
    sessionId,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
    turnId,
  }: TenantInput<"listCredentialHandovers">): TenantResult<"listCredentialHandovers"> {
    const session = this.records.session(sessionId);
    if (session === null) return { handovers: this.queuesStart(sessionId) ? [] : null, nextCursor: null };
    const field = orderedBy(order, CREATED_ORDER);
    const position = (handover: { credentialHandoverId: string; createdAt: number }) => ({
      id: handover.credentialHandoverId,
      key: handover[field],
    });
    const isNewestPage =
      order === "CreatedDescending" && after === undefined && search === undefined && turnId === undefined;
    const { items, nextCursor } = isNewestPage
      ? pageItems(this.records.newestHandovers(session, limit), { order, limit }, position)
      : pageOf(
          this.records.handoverHistory(sessionId, {
            from: turnId ?? session.details.newestTurnId,
            alone: turnId !== undefined,
            where: (handover) =>
              and(
                searched(search, query`json_extract(${handover.details}, '$.variableNames')`),
                keyset(order, query`${handover[field]}`, query`${handover.credentialHandoverId}`, after).where,
              ),
            orderBy: (handover) =>
              order === "CreatedDescending"
                ? []
                : keyset(order, query`${handover[field]}`, query`${handover.credentialHandoverId}`, after).orderBy,
            limit: limit + 1,
          }),
          limit,
          order,
          position,
          (handover) => handover,
        );
    const handovers = items.map(({ holder: _holder, ...handover }) =>
      CredentialHandoverSchema.parse({ ...handover, sessionId, tenantId }),
    );
    return { handovers, nextCursor };
  }

  protected getSnapshot(tenantId: string, snapshotId: string): Snapshot | null {
    const session = this.records.withSnapshot(snapshotId);
    if (session === null) return null;
    const snapshot = heldSnapshots(session).find((each) => each.snapshotId === snapshotId);
    return snapshot === undefined ? null : toSnapshot(tenantId, session.sessionId, snapshot);
  }

  private queuedCursor(
    tenantId: string,
    sessionId: string,
    after: number,
    turnId: string | null,
  ): TranscriptCursor | null {
    const queued = this.queuedRead(tenantId, sessionId);
    if (queued === null) return null;
    const { state, harness } = queued.session;
    const read = queued.turns.filter((turn) => turnId === null || turn.turnId === turnId);
    const inFlight = read.some((turn) => turn.state === "Offered");
    return { kind: "Lines", sessionState: state, harness, start: after, lastLineSeq: 0, inFlight };
  }

  protected async transcriptCursor(
    tenantId: string,
    sessionId: string,
    after: number,
    turnId: string | null,
  ): Promise<TranscriptCursor | null> {
    const session = this.sessionRow(sessionId);
    if (session === null) return this.queuedCursor(tenantId, sessionId, after, turnId);
    const asked = turnId === null ? null : this.records.turnIn(sessionId, turnId);
    const read =
      turnId === null ? this.inFlightTurns(sessionId) : [asked ?? []].flat().map((turn) => this.turnOf(turn));
    const before = asked === null ? 0 : this.records.linesBefore(asked);
    const running = read.find((turn) => turn.state === "Running");
    const tail = running === undefined ? null : await this.runningTail(tenantId, running);
    const ended = turnId === null ? session.last_line_seq : before + (asked?.lineCount ?? 0);
    return {
      kind: "Lines",
      sessionState: SessionStateSchema.parse(session.state),
      harness: HarnessSchema.parse(session.harness),
      start: Math.max(after, before),
      lastLineSeq: tail?.last ?? ended,
      inFlight: read.some((turn) => IN_FLIGHT.includes(turn.state)),
    };
  }

  protected async prepareOffer(
    tenantId: string,
    turnId: string,
    hostId: string,
    boxId: string,
    now: number,
  ): Promise<PreparedOffer> {
    const dispatching = this.dispatchingOffers.get(turnId);
    const live = dispatching?.hostId === hostId && dispatching.boxId === boxId ? dispatching.preparing : null;
    const prepared = await (live ?? this.tryPrepareOffer(tenantId, turnId, hostId, boxId, now)).catch(
      (error: unknown): Unprepared => {
        if (!storageFailed(error)) throw error;
        const detail = `object storage failed while the control plane prepared the turn's offer: ${error.message}; send the turn again`;
        return { kind: "Failed", reason: "StorageFailed", detail };
      },
    );
    if (prepared.kind !== "Failed") return prepared;
    return this.failUnprepared(tenantId, turnId, hostId, boxId, prepared);
  }

  private async tryPrepareOffer(
    tenantId: string,
    turnId: string,
    hostId: string,
    boxId: string,
    now: number,
  ): Promise<PreparedOffer | Unprepared> {
    const turn = this.turnRow(turnId);
    if (!this.awaitsClaim(turn, hostId, boxId)) return { kind: "Withdrawn" };
    return this.preparePending(tenantId, turn, hostId, now);
  }

  private async failUnprepared(
    tenantId: string,
    turnId: string,
    hostId: string,
    boxId: string,
    { reason, detail, advancesStreak }: Unprepared,
  ): Promise<PreparedOffer> {
    if (this.awaitsClaim(this.turnRow(turnId), hostId, boxId))
      await this.failTurn(tenantId, turnId, reason, detail, iso(Date.now()), "Idle", undefined, advancesStreak);
    return { kind: "Withdrawn" };
  }

  private awaitsClaim(turn: TurnRow | null, hostId: string, boxId: string): turn is TurnRow {
    const offered = turn?.state === "Offered" && turn.offer_sent === 1;
    const goes = turn?.state === "Running" && this.speaksLine(hostId);
    return (offered || goes) && turn.host_id === hostId && turn.box_id === boxId;
  }

  private async preparePending(
    tenantId: string,
    turn: TurnRow,
    hostId: string,
    now: number,
  ): Promise<PreparedOffer | Unprepared> {
    const turnId = turn.turn_id;
    const session = this.sessionRow(turn.session_id);
    if (session === null) return { kind: "Withdrawn" };
    if (session.harness === "Antigravity" && !(await this.antigravityHost(hostId))) return { kind: "Withdrawn" };
    const entry = this.bootEntry(session.harness);
    const boots = this.boxUnborn(turn);
    const bootVersion = boots ? entry.harnessVersion : null;
    const build = this.setupBuild(session.session_id);
    const persona = this.personaRow(session.persona_id);
    if (persona === null && build === null) {
      const detail = `the session runs on persona ${session.persona_id}, which is gone, so the turn has no secret set to run on; start a new session on an existing persona`;
      return { kind: "Failed", reason: "CredentialRefused", detail };
    }
    const kept = this.keptDisk(session.session_id);
    const disk = kept?.hostId === hostId ? await this.diskImage(session.session_id, kept.boxId) : null;
    if (kept?.hostId === hostId && disk === null) return this.dropDisk(session, turnId, kept);
    const uses =
      build === null ? connectorUses(this.ctx.storage, session.details.connectorIds).filter((use) => use.usable) : [];
    const recall =
      session.harness === "ClaudeCode" ? uses.find((use) => use.name === RECALL_CONNECTOR_NAME) : undefined;
    const recallToken = recall === undefined ? null : await this.storedConnectorToken(recall.connector_id, now);
    const recallVariables =
      recall === undefined || recallToken === null
        ? []
        : [
            { name: RECALL_TOKEN_VARIABLE, value: recallToken },
            { name: RECALL_ENDPOINT_VARIABLE, value: new URL(recall.url).origin, secret: false },
          ];
    const turnKey = await keyStoreOf(this.env).signingKey(TURN_TOKEN_PURPOSE);
    const tumpelMcp = build === null && this.tumpelMcp(session.session_id);
    const builtIn = tumpelMcp
      ? [{ connector_id: TUMPEL_CONNECTOR_ID, name: TUMPEL_CONNECTOR_ID, url: `${session.endpoint}/mcp` }]
      : [];
    const connectors: DispatchConnector[] = await Promise.all(
      [...uses, ...builtIn].map(async (use) => ({
        connectorId: use.connector_id,
        name: use.name,
        url: use.url,
        tokenUrl: `${session.endpoint}/v1/turns/${encodeURIComponent(turnId)}/connectors/${encodeURIComponent(use.connector_id)}/token`,
        tokenCredential: await turnToken(turnKey, tenantId, turnId, use.connector_id),
      })),
    );
    const sets = build === null ? this.personaSecretSets(session.persona_id) : build.secretSets;
    const union = this.secretUnion(sets);
    if (union.kind !== "Resolved") {
      return {
        kind: "Failed",
        reason: "CredentialRefused",
        detail: `${union.detail} Update the persona's secret sets, then send the turn again`,
      };
    }
    const members = await this.unsealMembers(union.members);
    const dispatch = dispatchVariables(entry, members, namedModel(turn), now);
    const memberName = dispatch.kind === "Expired" ? dispatch.name : dispatch.memberName;
    const harnessHolder = union.members.find(({ row }) => row.name === memberName);
    if (dispatch.kind === "Expired") {
      if (harnessHolder === undefined) throw new Error(`the secret set for member ${dispatch.name} vanished`);
      const refused = credentialProblem(
        dispatch,
        `secret set ${harnessHolder.set.name}`,
        session.harness,
        "send the turn again",
      );
      return { kind: "Failed", reason: "CredentialExpired", detail: `${refused.detail}; ${refused.fix}` };
    }
    const unsupported =
      turn.model_source === "Persona"
        ? unsupportedModel(harnessCredentialOf(entry, members, turn.model, now), turn.model)
        : null;
    if (unsupported !== null) {
      const refused = credentialProblem(
        unsupported,
        `persona ${session.persona_id}`,
        session.harness,
        "send the turn again",
      );
      return { kind: "Failed", reason: "CredentialRefused", detail: `${refused.detail}; ${refused.fix}` };
    }
    const settings = settingsOf(this.env);
    const host = await this.hostEntry(tenantId, hostId);
    const boot = boots ? await this.chooseBoot(session, build !== null, host, disk) : null;
    if (boot?.kind === "BaseImageGone") {
      this.records.transaction(() =>
        this.setPrebuildConfigurationFailing(boot.prebuildConfigurationId, "BaseImageGone", boot.detail, now),
      );
      return { kind: "Failed", reason: "BaseImageGone", detail: boot.detail };
    }
    if (build !== null && build.base === null) {
      const detail = `prebuild ${build.prebuildId} was keyed on a base image the tenant no longer keeps, so its setup turn cannot boot it; set the configuration Active to build on the current base image`;
      return { kind: "Failed", reason: "BaseImageGone", detail };
    }
    const base = boot?.kind === "Layer" ? boot.layer.base : (build?.base ?? null);
    const guest = await this.guestImage(
      session,
      bootVersion,
      host,
      settings.turnOfferTtlSeconds,
      settings.turnImageFetchBudgetSeconds,
      now,
      base === null ? disk : { kind: "Layered", base },
    );
    if (guest.kind === "NotReleased") {
      return { kind: "Failed", reason: "ImageNotReleased", detail: guest.detail };
    }
    const target = githubRepository(session.repository);
    const minted: Minted =
      target === null
        ? { kind: "NoToken" }
        : await this.repositoryToken(tenantId, target, now, build === null ? AGENT_SCOPE : CONTENTS_READ);
    if (build !== null && minted.kind !== "Minted") {
      const reason =
        minted.kind === "Refused" || minted.kind === "Outside" ? minted.detail : "no installation covers it";
      const detail = `a prebuild clones ${session.repository} with an installation token of the stage's GitHub App that reads its contents, and none was minted: ${reason}; connect GitHub for the repository's owner, then set the configuration Active`;
      return { kind: "Failed", reason: "RepositoryTokenRefused", detail, advancesStreak: minted.kind !== "Refused" };
    }
    const credential = repositoryCredential(dispatch.variables, minted);
    if (credential.kind === "Refused") {
      return {
        kind: "Failed",
        reason: "RepositoryTokenRefused",
        detail: credential.detail,
        advancesStreak: credential.nonTransient,
      };
    }
    const { source } = credential;
    const installations =
      build === null && minted.kind === "Minted"
        ? (await installationsOf(this.env.DB, tenantId)).filter(({ status }) => status === "Active")
        : null;
    const owners =
      installations === null || target === null ? null : await this.ownerTokens(tenantId, installations, target, now);
    if (owners !== null && !owners.ok) {
      return {
        kind: "Failed",
        reason: "RepositoryTokenRefused",
        detail: `${owners.detail}; send the turn again once GitHub answers, and check https://www.githubstatus.com if it keeps failing`,
        advancesStreak: false,
      };
    }
    const repositoryVariables =
      owners === null || target === null
        ? credential.variables
        : withOwnerTokens(credential.variables, owners.value, target);
    const variables = [...repositoryVariables, ...recallVariables].filter(({ name }) => name !== "TUMPEL_SESSION_ID");
    const { spineItem } = session.details;
    if (spineItem !== undefined) variables.push({ name: "RECALL_SPINE_ITEM", value: spineItem, secret: false });
    variables.push({ name: "TUMPEL_SESSION_ID", value: session.session_id, secret: false });
    if (tumpelMcp) variables.push({ name: "TUMPEL_ENDPOINT", value: session.endpoint, secret: false });
    if (recall !== undefined) {
      const hostName = host.name.trim();
      const sessionName = session.name?.trim();
      if (hostName) variables.push({ name: "RECALL_HOST", value: hostName, secret: false });
      if (sessionName) variables.push({ name: "RECALL_SESSION_NAME", value: sessionName, secret: false });
    }
    const repositoryHolder = union.members.find(({ row }) => row.name === REPOSITORY_TOKEN && row.kind === "Variable");
    const identity = await this.commitIdentityOf(
      minted,
      source,
      repositoryHolder?.set,
      sets.map(({ name }) => name).join(", "),
    );
    if (identity.kind === "Refused") {
      return {
        kind: "Failed",
        reason: "RepositoryTokenRefused",
        detail: identity.detail,
        advancesStreak: identity.nonTransient,
      };
    }
    const credentialHandoverId = newId();
    const handedOver = this.records.transaction(() => {
      if (!this.awaitsClaim(this.turnRow(turnId), hostId, turn.box_id)) return false;
      const { handovers, previousHandoverTurnId } = this.records.presentTurn(turnId).details;
      this.records.updateTurn(turnId, {
        phase: "Offered",
        unheldHeartbeats: 0,
        boot: toBoot(boot === null ? {} : { disk: guest.disk }),
        details: {
          image: bootedImage(guest.image),
          offeredBoot: boot === null ? undefined : offeredBoot(boot),
          previousHandoverTurnId: this.records.newestHandoverTurn(previousHandoverTurnId),
          handovers: [
            ...handovers,
            {
              credentialHandoverId,
              hostId,
              variableNames: variables.map((variable) => variable.name),
              createdAt: now,
              repositoryCredentialSource: source,
              ...(harnessHolder === undefined
                ? {}
                : {
                    holder: {
                      secretSetId: harnessHolder.set.secretSetId,
                      memberName: harnessHolder.row.name,
                      memberUpdatedAt: harnessHolder.row.updated_at,
                      memberRevision: harnessHolder.row.revision,
                    },
                  }),
            },
          ],
        },
      });
      if (boot !== null) this.records.updateSession(session.session_id, { harnessVersion: guest.harnessVersion });
      if (boot !== null && disk === null) this.forgetOldDiskImage(session.session_id);
      return true;
    });
    if (!handedOver) return { kind: "Withdrawn" };
    const stored = session.details.snapshots.toSorted((a, b) => b.snapshotSeq - a.snapshotSeq).slice(0, 1);
    const credentialSeconds = turnCredentialSeconds(settings);
    const snapshots = await this.downloads(stored, credentialSeconds, now);
    const prebuildLayers =
      boot?.kind === "Layer"
        ? [
            {
              ...(await this.signedDownload(
                { snapshotId: boot.layer.prebuildId, snapshotSeq: 1, storageKey: boot.layer.storageKey },
                credentialSeconds,
                now,
              )),
              digest: boot.layer.layerDigest,
            },
          ]
        : [];
    const personaFiles =
      build === null ? await this.personaFiles(tenantId, session.persona_id, credentialSeconds, now) : [];
    return {
      kind: "Ready",
      harnessVersion: guest.harnessVersion,
      credential: {
        credentialHandoverId,
        ...(harnessHolder === undefined ? {} : { secretSetId: harnessHolder.set.secretSetId }),
        expiresAt: iso(now + credentialSeconds * 1000),
        variables,
        arguments: dispatch.arguments,
        connectors,
        ...(installations === null || target === null
          ? {}
          : {
              gitHubAccounts: await gitHubAccounts(
                turnKey,
                session.endpoint,
                tenantId,
                turnId,
                turn.box_id,
                installations,
                target.owner,
              ),
            }),
        ...(dispatch.credentialFile === undefined ? {} : { credentialFile: dispatch.credentialFile }),
      },
      lastLineSeq: session.last_line_seq,
      snapshots,
      prebuildLayers,
      personaFiles,
      tools: [],
      image: guest.image,
      personaId: session.persona_id,
      personaName: persona?.name ?? SETUP_PERSONA_NAME,
      ...identity.identity,
    };
  }

  private async takesLayers(hostId: string): Promise<boolean> {
    return (
      (this.hostHeadroom(hostId)?.channel_protocol ?? 0) >= PREBUILD_CHANNEL_PROTOCOL &&
      takesPrebuildGuest(this.env.DB, hostId)
    );
  }

  protected layerHosts(hosts: FleetHost[], reports: ReportedHostUsage[]): FleetHost[] {
    return hosts.filter(
      ({ hostId, architecture, prebuildGuest }) =>
        prebuildGuest &&
        architecture === PREBUILD_ARCHITECTURE &&
        reports.some((report) => report.hostId === hostId && report.channelProtocol >= PREBUILD_CHANNEL_PROTOCOL),
    );
  }

  private buildHosts(session: SessionRow, hosts: FleetHost[], reports: ReportedHostUsage[]): FleetHost[] {
    return this.setupBuild(session.session_id) === null ? hosts : this.layerHosts(hosts, reports);
  }

  private async chooseBoot(
    session: SessionRow,
    buildsPrebuild: boolean,
    host: HostEntry,
    disk: DiskImage | null,
  ): Promise<BootDecision> {
    const { prebuildConfigurations, prebuildRecords, prebuildBaseImages } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const config = db
      .select({
        prebuildConfigurationId: prebuildConfigurations.prebuildConfigurationId,
        state: prebuildConfigurations.state,
      })
      .from(prebuildConfigurations)
      .where(eq(prebuildConfigurations.repository, session.repository))
      .get();
    const newest =
      config === undefined || config.state !== "Active"
        ? undefined
        : db
            .select({
              prebuildId: prebuildRecords.prebuildId,
              keyInputDigest: prebuildRecords.inputDigest,
              baseDigest: prebuildRecords.guestImageDigest,
              layerDigest: query<string>`json_extract(${prebuildRecords.details}, '$.layer.layerDigest')`,
              storageKey: query<string>`json_extract(${prebuildRecords.details}, '$.layer.storageKey')`,
              kernelDigest: prebuildBaseImages.kernelDigest,
              manifestDigest: prebuildBaseImages.manifestDigest,
            })
            .from(prebuildRecords)
            .leftJoin(prebuildBaseImages, eq(prebuildBaseImages.imageDigest, prebuildRecords.guestImageDigest))
            .where(
              and(
                eq(prebuildRecords.prebuildConfigurationId, config.prebuildConfigurationId),
                eq(prebuildRecords.state, "Done"),
                disk === null
                  ? undefined
                  : eq(prebuildRecords.guestImageDigest, (disk.kind === "Full" ? disk.image : disk.base).imageDigest),
              ),
            )
            .orderBy(desc(prebuildRecords.createdAt))
            .limit(1)
            .get();
    const base = disk?.kind === "Layered" ? disk.base : keptBase(newest);
    const amd64 = host.architecture === PREBUILD_ARCHITECTURE;
    const choice = bootChoice({
      optedOut: session.details.prebuildOptOut,
      buildsPrebuild,
      state: config === undefined ? null : PrebuildConfigurationStateSchema.parse(config.state),
      newest: newest === undefined ? null : { baseKept: base !== null },
      hostArchitecture: host.architecture,
      hostTakesLayers: newest !== undefined && amd64 && (await this.takesLayers(host.hostId)),
    });
    if (choice.kind === "Plain") {
      return {
        kind: "Plain",
        reason: choice.reason,
        detail: absenceDetail(choice.reason, session.repository, host.name),
      };
    }
    if (newest === undefined || config === undefined)
      throw new Error(`session ${session.session_id} boots a prebuild it has none of`);
    if (choice.kind === "BaseImageGone" || base === null) {
      return {
        kind: "BaseImageGone",
        prebuildConfigurationId: config.prebuildConfigurationId,
        detail: `prebuild ${newest.prebuildId} of ${session.repository} sits on base image ${newest.baseDigest}, which the tenant no longer keeps; set the configuration Active to build on the current base image, or start with noPrebuild`,
      };
    }
    return {
      kind: "Layer",
      layer: {
        prebuildId: newest.prebuildId,
        layerDigest: newest.layerDigest,
        keyInputDigest: newest.keyInputDigest,
        storageKey: newest.storageKey,
        base,
      },
    };
  }

  private async personaFiles(
    tenantId: string,
    personaId: string,
    seconds: number,
    now: number,
  ): Promise<PersonaFileDownload[]> {
    const { personaFiles } = tenantSchema;
    const files = durableDb(this.ctx.storage, tenantSchema)
      .select({
        path: personaFiles.path,
        mediaType: personaFiles.mediaType,
        digest: personaFiles.digest,
        sizeBytes: personaFiles.sizeBytes,
      })
      .from(personaFiles)
      .where(eq(personaFiles.personaId, personaId))
      .orderBy(personaFiles.path)
      .all();
    if (files.length === 0) return [];
    const signer = signerOf(
      this.env,
      this.env.R2_BUCKET_NAME,
      this.env.R2_ACCESS_KEY_ID,
      this.env.R2_SECRET_ACCESS_KEY,
    );
    const downloads: PersonaFileDownload[] = [];
    for (const file of files) {
      downloads.push({
        path: file.path,
        mediaType: file.mediaType,
        digest: file.digest,
        sizeBytes: file.sizeBytes,
        downloadUrl: await signer.presign("GET", personaFileKey(tenantId, file.digest), seconds, new Date(now)),
        downloadExpiresAt: iso(now + seconds * 1000),
      });
    }
    return downloads;
  }

  private async downloads(stored: StoredSnapshotRow[], seconds: number, now: number): Promise<SnapshotDownload[]> {
    const downloads: SnapshotDownload[] = [];
    for (const row of stored) {
      const format = legacySnapshot(row.storageKey) ? "LegacyRoot" : "Work";
      downloads.push({ ...(await this.signedDownload(row, seconds, now)), format });
    }
    return downloads;
  }

  private async signedDownload(
    row: StoredSnapshotRow,
    seconds: number,
    now: number,
  ): Promise<Omit<SnapshotDownload, "format">> {
    const signer = signerOf(
      this.env,
      this.env.R2_BUCKET_NAME,
      this.env.R2_ACCESS_KEY_ID,
      this.env.R2_SECRET_ACCESS_KEY,
    );
    return {
      snapshotId: row.snapshotId,
      snapshotSeq: row.snapshotSeq,
      storageKey: row.storageKey,
      downloadUrl: await signer.presign("GET", row.storageKey, seconds, new Date(now)),
      downloadExpiresAt: iso(now + seconds * 1000),
    };
  }

  protected async hostEntry(tenantId: string, hostId: string): Promise<HostEntry> {
    const host = await hostOf(this.env.DB, tenantId, hostId);
    if (host === null) throw new Error(`host ${hostId} runs a session of tenant ${tenantId}, which does not list it`);
    return host;
  }

  protected async hostName(tenantId: string, hostId: string): Promise<string> {
    return (await this.hostEntry(tenantId, hostId)).name;
  }

  protected async hostMessage(
    tenantId: string,
    hostId: string,
    message: SessionHostMessage,
  ): Promise<HostReply | Unprocessed | null> {
    if (message.type === "RestoreChunks") {
      const offered = this.offeredTurn(hostId, message);
      return offered.type === "Refused" ? offered : this.restoreChunks(tenantId, message);
    }
    if ((message.type === "TurnComplete" || message.type === "TurnFailed") && message.credentialFile !== undefined) {
      const offered = this.offeredTurn(hostId, message);
      if (offered.type === "Refused") return offered;
      await this.storeCredentialFile(offered.session, message.turnId, hostId, message.credentialFile);
    }
    if (message.type === "TurnRepositoryCloneFailed") return this.cloneFailed(tenantId, hostId, message);
    if (message.type === "TurnFailed") return this.turnFailed(tenantId, hostId, message);
    if (message.type === "TurnClaim") return this.turnClaim(tenantId, hostId, message);
    if (message.type === "SnapshotDone" || message.type === "SnapshotFailed") {
      return this.snapshotAnswer(tenantId, hostId, message);
    }
    if (message.type === "BoxGone" || message.type === "BoxTeardownFailed") {
      return this.teardownAnswer(tenantId, hostId, message);
    }
    if (message.type === "BoxSuspended") return this.boxSuspended(tenantId, hostId, message);
    if (message.type === "SuspendedDiskEvicted") return this.suspendedDiskEvicted(tenantId, hostId, message);
    const offered = this.offeredTurn(hostId, message);
    if (offered.type === "Refused") return offered;
    if (message.type === "TurnComplete") {
      await this.cancelConfirmed(tenantId, offered.turn);
      if (offered.turn.state === "Running") {
        const closed = await this.closedTail(tenantId, offered.turn).catch(unprocessed);
        if ("unprocessed" in closed) return closed;
      }
    }
    await this.turnEvent(tenantId, offered, message);
    return null;
  }

  private async cancelConfirmed(tenantId: string, { turn_id: turnId }: TurnRow): Promise<void> {
    const turn = this.records.presentTurn(turnId);
    if (!turn.details.cancelRequested) return;
    this.records.updateTurn(turnId, { details: { cancelRequested: false } });
    if (turn.state !== "Failed" || turn.details.failure?.reason !== "Evicted") return;
    const session = this.sessionRow(turn.sessionId);
    if (session?.state !== "Stopping" || session.box_id !== turn.boxId) return;
    await this.requestSnapshot(tenantId, session, turnId);
  }

  private openCancels(session: SessionRecord, hostId: string, boxId: string): TurnRecord[] {
    return this.records
      .openTurns(session)
      .filter((turn) => turn.details.cancelRequested && turn.hostId === hostId && turn.boxId === boxId);
  }

  private uploadExpiresAt(createdAt: number): number {
    return createdAt + settingsOf(this.env).snapshotDeadlineSeconds * 1000;
  }

  private uploadSecondsLeft(createdAt: number, now: number): number {
    return Math.floor((this.uploadExpiresAt(createdAt) - now) / 1000);
  }

  private async restoreChunks(tenantId: string, message: RestoreChunks): Promise<RestoreDownloads> {
    const now = Date.now();
    const seconds = turnCredentialSeconds(settingsOf(this.env));
    const held = [...new Set(message.chunks.map((chunk) => chunk.packDigest))].sort();
    const heads = await Promise.all(held.map((packDigest) => this.env.STORE.head(packKey(tenantId, packDigest))));
    const packs = held.flatMap((packDigest, at) => {
      const head = heads[at];
      return head === null || head === undefined ? [] : [{ pack_digest: packDigest, size_bytes: head.size }];
    });
    const signer = signerOf(
      this.env,
      this.env.R2_BUCKET_NAME,
      this.env.R2_ACCESS_KEY_ID,
      this.env.R2_SECRET_ACCESS_KEY,
    );
    const downloads = [];
    for (const pack of packs) {
      downloads.push({
        packDigest: pack.pack_digest,
        sizeBytes: pack.size_bytes,
        url: await signer.presign("GET", packKey(tenantId, pack.pack_digest), seconds, new Date(now)),
      });
    }
    return {
      type: "RestoreDownloads",
      turnId: message.turnId,
      part: message.part,
      packs: downloads,
      downloadExpiresAt: iso(now + seconds * 1000),
    };
  }

  private async cloneFailed(tenantId: string, hostId: string, message: CloneFailed): Promise<HostReply | null> {
    const offered = this.offeredTurn(hostId, message);
    if (offered.type === "Refused") return offered;
    const { turn, session } = offered;
    const discard: HostReply = { type: "BoxDiscard", sessionId: session.session_id, boxId: turn.box_id };
    const reason = cloneFailureOf(message.cause, message.detail);
    if (turn.state === "Failed" && turn.reason === reason) return discard;
    if (!IN_FLIGHT.includes(turn.state)) return null;
    const detail =
      reason === "RepositoryCloneFailed" ? this.cloneFailureDetail(session, message.detail) : message.detail;
    const discardBox = () => this.storeDiscard(session.session_id, hostId, turn.box_id);
    await this.failTurn(
      tenantId,
      turn.turn_id,
      reason,
      detail,
      message.failedAt,
      "Stopped",
      undefined,
      undefined,
      false,
      discardBox,
    );
    return discard;
  }

  private async turnFailed(
    tenantId: string,
    hostId: string,
    message: TurnFailed,
  ): Promise<HostReply | Unprocessed | null> {
    await this.line.stored([message.turnId]);
    const lined = this.line.turn(message.turnId);
    if (lined?.hostId === hostId) {
      this.endLine([lined], message.reason, message.detail, Date.now());
      return null;
    }
    const known = this.turnRow(message.turnId) !== null;
    if (!known && (message.reason === "Cancelled" || this.queuedOwner(message.turnId) !== null)) return null;
    const offered = this.offeredTurn(hostId, message);
    if (offered.type === "Refused") return offered;
    const { turn, session } = offered;

    await this.cancelConfirmed(tenantId, turn);
    const now = Date.now();
    if (message.reason === "HostUpdating" && turn.state === "Offered") {
      await this.offerElsewhere(tenantId, session, turn);
      return null;
    }
    if (message.reason === "HostDegraded" && turn.state === "Offered") {
      this.requeue(turn.turn_id, session, this.boxUnborn(turn) ? "Stopped" : "Idle");
      return null;
    }
    if (message.reason === "PoolExhausted" && turn.state === "Offered") {
      this.refusedTurns.set(hostId, (this.refusedTurns.get(hostId) ?? new Set()).add(turn.turn_id));
      const kept = this.keptDisk(session.session_id);
      if (kept?.hostId === hostId)
        this.requeue(turn.turn_id, session, "Suspended", { host_id: hostId, box_id: kept.boxId });
      else this.requeue(turn.turn_id, session, "Stopped");
      await this.wakeDiskShort(tenantId, [session.box_disk_mib]);
      return null;
    }
    const handedOver =
      message.reason === "HostUpdating" &&
      turn.state === "Running" &&
      linesIn(await this.closedTail(tenantId, turn)) === 0;
    if (handedOver || (message.reason === "NotClaimed" && IN_FLIGHT.includes(turn.state))) {
      this.records.updateTurn(turn.turn_id, {
        state: "Offered",
        phase: "Offered",
        unheldHeartbeats: 0,
        boxMemory: toBoxMemory({}),
        updatedAt: now,
      });
      const offeredAgain = this.presentTurnRow(turn.turn_id);
      if (!handedOver) return this.composeOffer(tenantId, session, offeredAgain);
      await this.offerElsewhere(tenantId, session, offeredAgain);
      return null;
    }
    const detail =
      message.reason === "CredentialRefused"
        ? this.refusedSetDetail(session, turn.turn_id, hostId, message.detail)
        : message.detail;
    if (turn.state === "Running") {
      const orders = await this.ordersOutOf(turn).catch(unprocessed);
      if (!Array.isArray(orders)) return orders;
      for (const order of orders) this.adopt(order);
      const closed = await this.closedTail(tenantId, turn).catch(unprocessed);
      if ("unprocessed" in closed) return closed;
    }
    await this.failTurn(tenantId, turn.turn_id, message.reason, detail, message.failedAt, "Idle", message.resetsAt);
    return null;
  }

  private offeredTurn(
    hostId: string,
    message: TurnEvent | CloneFailed | TurnFailed | RestoreChunks,
  ): OfferedTurn | Refused {
    const turn = this.turnRow(message.turnId);
    const session = turn === null ? null : this.sessionRow(turn.session_id);
    if (turn === null || session === null || turn.host_id !== hostId) {
      return refused(`host ${hostId} sent ${message.type} for turn ${message.turnId}, which is not offered to it`);
    }
    return { type: "Offered", turn, session };
  }

  private async turnClaim(tenantId: string, hostId: string, message: TurnClaim): Promise<HostReply> {
    const turn = this.turnRow(message.turnId);
    if (turn === null) {
      return refused(`host ${hostId} sent ${message.type} for turn ${message.turnId}, which is not offered to it`);
    }
    const matches = turn.host_id === hostId && turn.box_id === message.boxId;
    if (matches && turn.state === "Running") return { type: "TurnClaimed", turnId: turn.turn_id };
    if (!matches || turn.state !== "Offered" || turn.offer_sent !== 1) {
      const session = this.sessionRow(turn.session_id);
      if (session?.box_id !== message.boxId || session.state === "Stopped" || session.state === "Archived") {
        await this.host(hostId).send({ type: "BoxDiscard", sessionId: turn.session_id, boxId: message.boxId });
      }
      return { type: "TurnWithdrawn", turnId: turn.turn_id };
    }
    if (!(await this.opensTranscript(tenantId, turn))) return this.turnClaim(tenantId, hostId, message);
    const takesSteers = message.takesSteers === true;
    this.startsRunning(turn, takesSteers, message.retainedDisk === true);
    if (takesSteers) await this.pushSteers(hostId, [turn.turn_id]);
    return { type: "TurnClaimed", turnId: turn.turn_id };
  }

  private async opensTranscript(tenantId: string, turn: TurnRow): Promise<boolean> {
    const { turn_id: turnId, session_id: sessionId, host_id: hostId } = turn;
    const { harness, lastLineSeq } = this.records.presentSession(sessionId);
    const row = { turnId, tenantId, hostId, sessionId, harness: HarnessSchema.parse(harness), lastLineSeq };
    await openTranscript(this.env.DB, row, Date.now());
    this.runningTails.delete(turnId);
    const now = this.turnRow(turnId);
    if (now === null || !IN_FLIGHT.includes(now.state)) await closeTranscript(this.env.DB, turnId, Date.now());
    return (
      now?.state === "Offered" &&
      now.offer_sent === turn.offer_sent &&
      now.host_id === hostId &&
      now.box_id === turn.box_id
    );
  }

  private startsRunning(turn: TurnRow, takesSteers: boolean, retainedDisk: boolean): void {
    const now = Date.now();
    this.records.transaction(() => {
      this.records.updateTurn(turn.turn_id, {
        state: "Running",
        takesSteers: Number(takesSteers),
        boxMemory: toBoxMemory({ reservedMib: this.records.presentSession(turn.session_id).boxMemoryMib }),
        updatedAt: now,
        readyAt: requestSignedAt() ?? 0,
        details: retainedDisk ? { offeredBoot: undefined } : {},
      });
      if (this.records.presentSession(turn.session_id).state !== "Running")
        this.records.updateSession(turn.session_id, { state: "Running", updatedAt: now });
      this.appendEvent({ event: "TurnStarted", turnId: turn.turn_id, sessionId: turn.session_id }, now);
      this.prebuildBuilding(turn.session_id, now);
    });
  }

  private async turnEvent(tenantId: string, { turn, session }: OfferedTurn, message: TurnEvent): Promise<void> {
    const now = Date.now();
    if (message.type === "TurnRepositoryReady") return this.recordCheckout(turn, session, message);
    if (message.type === "TurnImageFetching") return;
    if (turn.state !== "Running") return;
    if (message.type === "TurnSteerDelivered") return this.steerDelivered(turn.turn_id, message.steerId);
    if (message.type === "TurnLines")
      return this.appendLines(tenantId, session, turn, message.firstLineSeq, message.lines, now);
    const { last: held, outcome } = await this.closedTail(tenantId, turn);
    if (message.lastLineSeq !== held) {
      return this.failTurn(
        tenantId,
        turn.turn_id,
        "TranscriptGap",
        `the turn completed at lineSeq ${message.lastLineSeq}, but the control plane holds lines up to ${held}; the lines in between were lost on the channel, so send the turn again`,
        iso(now),
      );
    }
    const incomplete = this.incompleteResult(session, outcome);
    if (incomplete !== null) {
      return this.failTurn(tenantId, turn.turn_id, "HarnessExitedWithoutResult", incomplete, iso(now));
    }
    if (this.snapshotAsked(turn.turn_id)) return;
    if (message.warning !== undefined) return this.requestSnapshot(tenantId, session, turn.turn_id, message.warning);

    await this.askSnapshot(tenantId, session, turn.turn_id);
  }

  private recordCheckout(
    turn: TurnRow,
    session: SessionRow,
    { prebuildInputDigest }: Extract<TurnEvent, { type: "TurnRepositoryReady" }>,
  ): void {
    if (!IN_FLIGHT.includes(turn.state) || turn.box_id !== session.box_id) return;
    this.records.transaction(() => {
      this.releaseDisk(session.session_id);
      const held = this.records.presentTurn(turn.turn_id);
      const { offeredBoot } = held.details;
      if (held.state === "Running" && offeredBoot !== undefined) {
        if (offeredBoot.kind === "Layer" && prebuildInputDigest !== undefined)
          this.records.updateTurn(held.turnId, {
            boot: toBoot({ ...bootOf(held), checkoutDigest: prebuildInputDigest }),
          });
        return;
      }
      const { prebuildBoot, checkoutDigest } = this.records.presentSession(session.session_id).details;
      this.records.updateSession(session.session_id, {
        details: { checkoutDigest: prebuildBoot === undefined ? undefined : (prebuildInputDigest ?? checkoutDigest) },
      });
    });
  }

  protected releaseConnectors(): void {
    releaseConnectorCredentials(this.ctx.storage, () =>
      this.records
        .openSessions()
        .filter((session) => this.inFlightOf(session).some((turn) => turn.state === "Running"))
        .flatMap((session) => session.details.connectorIds),
    );
  }

  private snapshotAsked(turnId: string): boolean {
    return this.records.presentTurn(turnId).details.snapshotRequests.length > 0;
  }

  private snapshotLive(turnId: string): boolean {
    const createdAfter = Date.now() + 1000 - settingsOf(this.env).snapshotDeadlineSeconds * 1000;
    return this.records.presentTurn(turnId).details.snapshotRequests.some(({ createdAt }) => createdAt >= createdAfter);
  }

  private async snapshotNotStored(
    tenantId: string,
    request: SnapshotRequest,
    detail: string,
    sessionState: "Idle" | "Stopped" = "Idle",
  ): Promise<void> {
    await this.failTurn(
      tenantId,
      request.turnId,
      "SnapshotNotStored",
      `${detail}; send the turn again`,
      iso(Date.now()),
      sessionState,
    );
  }

  private incompleteResult(session: SessionRow, { result }: TurnOutcome): string | null {
    if (this.setupBuild(session.session_id) !== null) return null;
    if (harnessResultOf(HarnessSchema.parse(session.harness)) === null) return null;
    if (result === "StoppedAtToolCall")
      return "the harness stopped with a tool call open. Send the turn again to continue it.";
    if (result === "Success") return null;
    return "the harness exited without printing a successful result, so the turn stopped before it finished; the session's next snapshot keeps the work done so far, so send the turn again to continue it";
  }

  private async endTurn(
    tenantId: string,
    turn: TurnRow,
    now: number,
    cancels: boolean,
    record: (ended: EndedTranscript) => {
      entered: SessionState;
      emit: boolean;
      resetsAt: string | undefined;
      tells: boolean;
    },
  ): Promise<void> {
    const ended = await this.endedTranscript(tenantId, turn);
    const advanced = this.records.transaction(() => {
      const current = this.turnRow(turn.turn_id);
      if (current === null || !IN_FLIGHT.includes(current.state) || current.host_id !== turn.host_id) return null;
      const { entered, emit, resetsAt, tells } = record(ended);
      this.recordCost(turn.turn_id, ended.cost);
      const reset = resetsAt === undefined ? null : Date.parse(resetsAt);
      const resendScheduled = reset !== null && reset > Date.now() && this.resends(turn);
      if (resendScheduled)
        this.records.updateSession(turn.session_id, {
          details: { resend: { turnId: turn.turn_id, resendAt: iso(reset), attempts: 0 } },
        });
      else if (tells) this.tellRefusedWakes(turn.session_id, turn.turn_id, now);
      if (emit) this.sessionEntered(turn.session_id, entered, now, turn.turn_id);
      else this.restartStep(turn.session_id, now);
      this.releaseConnectors();
      const next = this.takeNextWaiting(turn.session_id, now);
      const settled = this.records.presentSession(turn.session_id);
      const snapshots =
        ((settled.state === "Stopping" && !cancels) || (settled.state === "Idle" && next === null)) &&
        !this.snapshotLive(turn.turn_id);
      const request = snapshots ? this.addSnapshotRequest(tenantId, settled.sessionId, turn.turn_id) : null;
      return { next, resendScheduled, request };
    });
    if (advanced === null) return;
    if (cancels) await this.host(turn.host_id).send({ type: "TurnCancel", turnId: turn.turn_id });
    const { next, resendScheduled, request } = advanced;
    if (resendScheduled) await this.armAlarm();
    this.runningTails.delete(turn.turn_id);
    if (request !== null) return this.sendSnapshotRequest(turn.host_id, request);
    if (next !== null) await this.startWaiting(tenantId, turn.session_id, next);
  }

  private async appendLines(
    tenantId: string,
    session: SessionRow,
    turn: TurnRow,
    firstLineSeq: number,
    texts: string[],
    now: number,
  ): Promise<void> {
    const { last, row } = await this.runningTail(tenantId, turn);
    const sent = { firstLineSeq, texts, now };
    const stored =
      row === null
        ? await this.storeListed(tenantId, session, turn, last, sent)
        : await storeLines(this.env, row, sent);
    if (stored.kind === "Held" || stored.kind === "Closed") return;
    if (stored.kind === "Gap") {
      return this.failTurn(
        tenantId,
        turn.turn_id,
        "TranscriptGap",
        `the turn sent lines from lineSeq ${firstLineSeq}, but the control plane holds lines up to ${last}; the lines in between were lost on the channel, so the control plane stopped the turn; send the turn again to continue from the work it did`,
        iso(now),
        "Idle",
        undefined,
        undefined,
        true,
      );
    }
    await tellFollowers(this.env.EVENTS.getByName(tenantId), HarnessSchema.parse(session.harness), stored.read);
  }

  private async storeListed(
    tenantId: string,
    session: SessionRow,
    turn: TurnRow,
    last: number,
    sent: SentLines,
  ): Promise<StoredLines> {
    const { session_id: sessionId } = session;
    const { turn_id: turnId } = turn;
    const fits = fitted({ tenantId, sessionId, turnId, lastLineSeq: last }, sent);
    if (fits.kind !== "Fits") return fits;
    const { lines } = fits;
    const span = { first: last + 1, last: last + lines.length };
    const { read, outcome } = readLines(HarnessSchema.parse(session.harness), lines);
    await this.env.STORE.put(chunkKey(tenantId, sessionId, turnId, span.first, span.last), encodeLines(lines), {
      customMetadata: resultMetadata(outcome),
    });
    this.rememberTail(
      turnId,
      this.runningTail(tenantId, turn).then((tail) => withChunk(tail, span, outcome)),
    );
    return { kind: "Stored", read };
  }

  private async failTurn(
    tenantId: string,
    turnId: string,
    reason: TurnFailureReason,
    detail: string,
    failedAt: string,
    sessionState: "Idle" | "Failed" | "Stopping" | ColdSessionState = "Idle",
    resetsAt?: string,
    advancesStreak?: boolean,
    cancels = false,
    onSettled?: () => void,
  ): Promise<void> {
    const turn = this.turnRow(turnId);
    if (turn === null || !IN_FLIGHT.includes(turn.state)) return;
    const streak = advancesStreak ?? reasonAdvancesStreak(reason);
    if (this.sessionRow(turn.session_id)?.host_id !== turn.host_id) {
      return this.recordTurnFailure(
        turn.session_id,
        turnId,
        reason,
        detail,
        failedAt,
        turn.line_count,
        Date.now(),
        streak,
      );
    }
    const unstored = reason === "SnapshotNotStored" || this.snapshotAsked(turnId);
    const failure = unstored
      ? {
          reason: "SnapshotNotStored" as const,
          detail: `the harness finished the turn, but the snapshot of its work was not stored, so the turn did not complete: ${detail}`,
          advancesStreak: false,
        }
      : { reason, detail, advancesStreak: streak };
    const now = Date.now();
    let buildFailed = false;
    await this.endTurn(tenantId, turn, now, cancels, (ended) => {
      this.recordTurnFailure(
        turn.session_id,
        turnId,
        failure.reason,
        failure.detail,
        failedAt,
        ended.lineCount,
        now,
        failure.advancesStreak,
      );
      if ((reason === "Cancelled" || cancels) && turn.state === "Running")
        this.records.updateTurn(turnId, { details: { cancelRequested: true } });
      const before = this.sessionRow(turn.session_id)?.state;
      const unborn = sessionState === "Idle" && turn.state === "Offered" && this.boxUnborn(turn);
      const entered = unborn ? "Stopped" : sessionState;
      this.records.updateSession(turn.session_id, { state: entered, lastLineSeq: ended.lastLineSeq, updatedAt: now });
      if (entered === "Failed") this.recordSessionFailure(turn.session_id, failure.reason, failure.detail);
      onSettled?.();
      buildFailed = this.recordBuildFailure(
        turn.session_id,
        turn.state === "Offered" ? "Dispatch" : "Build",
        `turn ${turnId} failed ${failure.reason}: ${failure.detail}`,
        setupTurnFault(reason, detail),
        now,
      );
      return {
        entered,
        emit: entered !== before || (entered !== "Archived" && entered !== "Suspended"),
        resetsAt: failure.reason === "PlanLimitReached" && entered === "Idle" ? resetsAt : undefined,
        tells: turn.state === "Running" && reason !== "Cancelled" && entered !== "Failed",
      };
    });
    if (buildFailed) await this.armAlarm();
  }

  private async failBuild(sessionId: string, detail: string, fault: BuildFault): Promise<void> {
    const now = Date.now();
    if (this.records.transaction(() => this.recordBuildFailure(sessionId, "Upload", detail, fault, now)))
      await this.armAlarm();
  }

  private boxUnborn(turn: TurnRow): boolean {
    const session = this.records.session(turn.session_id);
    if (session?.boxId !== turn.box_id) return false;
    for (const other of this.records.newestFirst(session)) {
      if (other.turnId === turn.turn_id || other.state === "Offered" || !isHead(other)) continue;
      if (other.boxId === turn.box_id) return false;
      if (reachedHost(other)) return true;
    }
    return true;
  }

  private async requestSnapshot(
    tenantId: string,
    session: Pick<SessionRow, "session_id" | "host_id">,
    turnId: string,
    warning?: string,
  ): Promise<void> {
    const request = this.addSnapshotRequest(tenantId, session.session_id, turnId, warning);
    await this.sendSnapshotRequest(session.host_id, request);
  }

  private async askSnapshot(tenantId: string, session: SessionRow, turnId: string): Promise<void> {
    if (this.signsRequests(session.host_id)) return this.requestSnapshot(tenantId, session, turnId);
    const request = this.newSnapshotRequest(tenantId, session.session_id, turnId);
    let sent: OfferSent | undefined;
    try {
      const order = await this.snapshotOrder(request, request.createdAt);
      sent = await this.channel(session.host_id).askSnapshot(order, request);
    } finally {
      if (sent !== "Sent") this.adopt(request);
    }
  }

  private async sendSnapshotRequest(hostId: string, request: SnapshotRequest): Promise<void> {
    await this.host(hostId).send(await this.snapshotOrder(request, request.createdAt));
  }

  private addSnapshotRequest(tenantId: string, sessionId: string, turnId: string, warning?: string): SnapshotRequest {
    const request = this.newSnapshotRequest(tenantId, sessionId, turnId);
    this.recordSnapshotRequest(request, warning);
    return request;
  }

  private newSnapshotRequest(tenantId: string, sessionId: string, turnId: string): SnapshotRequest {
    const session = this.records.presentSession(sessionId);
    const { snapshots, snapshotFailures } = session.details;
    const taken = [...snapshots, ...snapshotFailures, ...this.openRequests(session)];
    const snapshotSeq = Math.max(0, ...taken.map((snapshot) => snapshot.snapshotSeq)) + 1;
    const firstId = turnSnapshotIdOf(turnId);
    const snapshotId = taken.some((snapshot) => snapshot.snapshotId === firstId) ? newId() : firstId;
    const capture = this.setupBuild(sessionId) === null ? "work" : "layer";
    const storageKey = `${tenantId}/${sessionId}/${capture}/${String(snapshotSeq).padStart(8, "0")}-${snapshotId}`;
    return { snapshotId, sessionId, turnId, boxId: session.boxId, snapshotSeq, storageKey, createdAt: Date.now() };
  }

  private recordSnapshotRequest({ sessionId: _session, turnId, ...request }: SnapshotRequest, warning?: string): void {
    const { snapshotRequests } = this.records.presentTurn(turnId).details;
    this.records.updateTurn(turnId, {
      details: { snapshotRequests: [...snapshotRequests, request], ...(warning === undefined ? {} : { warning }) },
    });
  }

  private async snapshotOrder(
    request: SnapshotRequest,
    createdAt: number,
  ): Promise<Extract<BoxOrder, { type: "SnapshotRequest" }>> {
    const deadlineSeconds = settingsOf(this.env).snapshotDeadlineSeconds;
    const uploadUrl = await signerOf(
      this.env,
      this.env.R2_BUCKET_NAME,
      this.env.R2_ACCESS_KEY_ID,
      this.env.R2_SECRET_ACCESS_KEY,
    ).presign("PUT", request.storageKey, deadlineSeconds, new Date(createdAt));
    return {
      type: "SnapshotRequest",
      snapshotId: request.snapshotId,
      sessionId: request.sessionId,
      boxId: request.boxId,
      turnId: request.turnId,
      snapshotSeq: request.snapshotSeq,
      storageKey: request.storageKey,
      uploadUrl,
      uploadExpiresAt: iso(this.uploadExpiresAt(createdAt)),
      capture: request.storageKey.includes(LAYER_SNAPSHOT_PATH) ? "Layer" : "Work",
    };
  }

  private async snapshotOutcome(
    tenantId: string,
    hostId: string,
    request: SnapshotRequest,
    message: Extract<HostMessage, { type: "SnapshotDone" }>,
  ): Promise<{ kind: "Rejected"; detail: string } | { kind: "Answered" } | ({ kind: "Stored" } & SnapshotStored)> {
    const rejected = async (detail: string) => ({
      kind: "Rejected" as const,
      detail: `host ${await this.hostName(tenantId, hostId)} ${detail}`,
    });
    if (legacySnapshot(request.storageKey)) {
      return rejected(
        `answered snapshot ${request.snapshotId}, which was asked for in the pack format before this control plane stored one object per snapshot, so the session keeps its previous snapshot and its next turn snapshots again`,
      );
    }
    const head = await this.env.STORE.head(request.storageKey);
    if (head === null) {
      return rejected(
        `answered SnapshotDone, but object storage holds nothing under ${request.storageKey}; check the host's uploads to object storage`,
      );
    }
    if (head.size !== message.sizeBytes) {
      return rejected(
        `answered SnapshotDone with ${message.sizeBytes} bytes, but object storage holds ${head.size} bytes under ${request.storageKey}, so the session keeps its previous snapshot`,
      );
    }
    const turn = this.turnRow(request.turnId);
    const ended = turn === null ? null : await this.endedTranscript(tenantId, turn);
    const replaced = this.replacedSnapshots(request.sessionId);
    const undeleted = await this.deleteReplaced(replaced);
    return this.ctx.blockConcurrencyWhile(async () =>
      this.records.transaction(() => {
        this.adopt(request);
        if (!this.requestPending(request)) return { kind: "Answered" };
        const forgotten = { replaced, undeleted };
        return { kind: "Stored", ...this.storeSnapshot(request, message.sizeBytes, message.digest, ended, forgotten) };
      }),
    );
  }

  private recordSnapshotFailure(request: SnapshotRequest, reason: string, detail: string, failedAt: string): boolean {
    return this.records.transaction(() => {
      this.adopt(request);
      return this.writeSnapshotFailure(request, reason, detail, failedAt);
    });
  }

  private writeSnapshotFailure(request: SnapshotRequest, reason: string, detail: string, failedAt: string): boolean {
    if (!this.requestPending(request)) return false;
    this.touchDrain(request.sessionId);
    this.endRequest(request);
    const { sessionId, createdAt: _askedAt, ...failed } = request;
    const { snapshotFailures } = this.records.presentSession(sessionId).details;
    const failure = { ...failed, reason, detail, failedAt, createdAt: Date.now() };
    this.records.updateSession(sessionId, { details: { snapshotFailures: [...snapshotFailures, failure] } });
    return true;
  }

  private endRequest({ turnId, snapshotId }: SnapshotRequest): void {
    const { snapshotRequests } = this.records.presentTurn(turnId).details;
    this.records.updateTurn(turnId, {
      details: { snapshotRequests: snapshotRequests.filter((request) => request.snapshotId !== snapshotId) },
    });
  }

  private async snapshotAnswer(
    tenantId: string,
    hostId: string,
    message: Extract<HostMessage, { type: "SnapshotDone" | "SnapshotFailed" }>,
  ): Promise<Refused | Unprocessed | null> {
    const notStored = async (reason: SnapshotNotStored["reason"]): Promise<null> => {
      await this.host(hostId).send({ type: "SnapshotNotStored", snapshotId: message.snapshotId, reason });
      return null;
    };
    const isAnswered = ({ snapshotId }: { snapshotId: string }): boolean => snapshotId === message.snapshotId;
    const storedSnapshot = () =>
      this.records
        .openSessions()
        .flatMap(({ sessionId, details }) => details.snapshots.map((snapshot) => ({ ...snapshot, sessionId })))
        .find(isAnswered);
    const openRequest = () =>
      this.records
        .openSessions()
        .flatMap((session) => this.openRequests(session))
        .find(isAnswered);
    const answered = async (): Promise<null> => {
      const stored = storedSnapshot();
      if (stored === undefined) return notStored("RequestNotPending");
      await this.collectSnapshots(tenantId, stored, Date.now());
      return null;
    };
    let request = openRequest();
    if (request === undefined && storedSnapshot() === undefined) {
      const orders = await this.ordersOut(hostId).catch(unprocessed);
      if (!Array.isArray(orders)) return orders;
      request = openRequest() ?? orders.find(isAnswered);
    }
    if (request === undefined) {
      if (message.type === "SnapshotFailed") return null;
      return answered();
    }
    const session = this.sessionRow(request.sessionId);
    if (session?.host_id !== hostId) {
      return refused(
        `host ${hostId} answered snapshot ${message.snapshotId} of tenant ${tenantId}, which it was not asked for`,
      );
    }
    if (message.type === "SnapshotFailed") {
      this.recordSnapshotFailure(request, message.reason, message.detail, message.failedAt);
      const detail = `snapshot ${request.snapshotId} failed ${message.reason}: ${message.detail}`;
      await this.failBuild(session.session_id, detail, layerFault(message.reason, message.detail));
      const boxless = session.state === "Stopping" && message.reason === "BoxNotFound";
      await this.snapshotNotStored(tenantId, request, detail, boxless ? "Stopped" : "Idle");
      if (boxless) {
        if (this.sessionRow(session.session_id)?.state === "Stopping")
          this.setSessionState(session.session_id, "Stopped", Date.now());
        await this.evictionSettled(tenantId, session.session_id);
      }
      if (session.state === "Stopping" && message.reason !== "BoxNotFound")
        await this.returnToIdle(tenantId, session.session_id);
      return null;
    }
    const outcome = await this.snapshotOutcome(tenantId, hostId, request, message);
    if (outcome.kind === "Answered") return answered();
    if (outcome.kind === "Rejected") {
      if (!this.recordSnapshotFailure(request, "UploadRejected", outcome.detail, iso(Date.now()))) return answered();
      await this.failBuild(session.session_id, outcome.detail, "Host");
      await this.snapshotNotStored(tenantId, request, outcome.detail);
      if (session.state === "Stopping") await this.returnToIdle(tenantId, session.session_id);
      return notStored("Rejected");
    }
    const { now, next, queued } = outcome;
    if (queued) await ringTenantAlarm(this.ctx.storage, now);
    if (next !== null) await this.startWaiting(tenantId, request.sessionId, next);
    if (this.sessionRow(session.session_id)?.state === "Stopping") {
      await this.stopBox(tenantId, session);
    }
    await this.collectSnapshots(tenantId, request, now);
    return null;
  }

  private storeSnapshot(
    request: SnapshotRequest,
    sizeBytes: number,
    digest: string,
    ended: EndedTranscript | null,
    forgotten: { replaced: string[]; undeleted: string[] },
  ): SnapshotStored {
    const { sessionId, turnId, createdAt: _askedAt, ...snapshot } = request;
    const now = Date.now();
    const completes = this.turnRow(turnId)?.state === "Running";
    let layered = false;
    const next = this.records.transaction(() => {
      this.endRequest(request);
      const replaces = this.openRequests(this.records.presentSession(sessionId)).length === 0;
      this.queueDeletions(forgotten.undeleted, now);
      const snapshots = this.records
        .presentSession(sessionId)
        .details.snapshots.filter(({ storageKey }) => !forgotten.replaced.includes(storageKey))
        .map((older) => (replaces && older.snapshotSeq < snapshot.snapshotSeq ? { ...older, replaced: true } : older));
      const stored = { ...snapshot, turnId, sizeBytes, createdAt: now, updatedAt: now };
      this.records.updateSession(sessionId, { details: { snapshots: [...snapshots, stored] } });
      layered = this.publishLayer(sessionId, { storageKey: request.storageKey, digest, sizeBytes }, now);
      const state = layered ? "Stopping" : "Idle";
      if (!completes || ended === null) {
        if (layered) this.setSessionState(request.sessionId, state, now);
        return null;
      }
      this.records.updateTurn(turnId, { state: "Completed", lineCount: ended.lineCount, updatedAt: now });
      this.recordCost(turnId, ended.cost);
      this.records.updateSession(sessionId, { state, lastLineSeq: ended.lastLineSeq, updatedAt: now });
      this.appendEvent({ event: "TurnCompleted", turnId, sessionId, ...this.missedSteers(turnId) }, now);
      this.turnSettled({ kind: "Completed", sessionId: request.sessionId, turnId: request.turnId }, now);
      noticeCompleted(this.records, this.records.presentTurn(turnId));
      this.tellRefusedWakes(sessionId, turnId, now);
      this.sessionEntered(request.sessionId, state, now, request.turnId);
      this.releaseConnectors();
      return this.takeNextWaiting(request.sessionId, now);
    });
    if (completes) this.runningTails.delete(turnId);
    this.touchDrain(request.sessionId);
    return { now, completes, next, queued: layered || forgotten.undeleted.length > 0 };
  }
}
