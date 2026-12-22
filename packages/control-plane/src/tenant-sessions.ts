import { DurableObject } from "cloudflare:workers";
import type { BoxRetentionSchema, ServeConnectorTokenResultSchema } from "@tumpel/schemas";
import {
  CredentialHandoverSchema,
  HarnessSchema,
  type PatchSessionTagsResultSchema,
  PrebuildConfigurationStateSchema,
  type PrebuildFailingReasonSchema,
  type PrebuildFailurePhaseSchema,
  RequestCallerSchema,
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
  TranscriptLineSchema,
  TurnFailedEventSchema,
  TurnFailureSchema,
  TurnImageSchema,
  TurnOfferSchema,
  TurnSchema,
  type TurnSendSchema,
  TurnSummarySchema,
} from "@tumpel/schemas";
import {
  and,
  asc,
  type Column,
  count,
  countDistinct,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  max,
  ne,
  not,
  notExists,
  notInArray,
  or,
  sql as query,
  type SQL,
} from "drizzle-orm";
import { alias, type SQLiteSelect } from "drizzle-orm/sqlite-core";
import type { z } from "zod";
import { errorOf } from "./backoff.ts";
import { boundedTo, turnFailureDetail } from "./bounded-detail.ts";
import { HOLDS_CHANNEL_PROTOCOL } from "./channel/control.ts";
import type {
  BootImage,
  BoxHold,
  BoxOrder,
  DispatchConnector,
  HostDiskFree,
  HostMessage,
  HostReportedHealth,
  PersonaFileDownload,
  PreparedOffer,
  ReportedUsage,
  SnapshotDownload,
  StoredControlMessage,
} from "./channel/protocol.ts";
import {
  ANTIGRAVITY_CHANNEL_PROTOCOL,
  PREBUILD_CHANNEL_PROTOCOL,
  UNNAMED_MODEL_CHANNEL_PROTOCOL,
} from "./channel/protocol.ts";
import { SETUP_BOX } from "./claude-setup.ts";
import { compactorOf, harnessResultOf } from "./compact.ts";
import { TURN_TOKEN_PURPOSE, turnToken } from "./connector-oauth.ts";
import {
  copyPersonaConnectors,
  downConnectorNotice,
  RECALL_CONNECTOR_NAME,
  releaseConnectorCredentials,
  sessionConnectorUses,
} from "./connector-rows.ts";
import { accessTokenExpiry } from "./credential-file.ts";
import { credentialProblem, type SecretMember } from "./credentials.ts";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { boundValue, inJsonList, rowId, singleRow } from "./db/values.ts";
import { deployDraining, type RunningTurns } from "./deploy-drain";
import { generateDataKey, seal, unseal } from "./envelope.ts";
import { EventAttachmentSchema, sendEvent } from "./event-sockets.ts";
import { type FoldCandidate, foldPrompts } from "./fold-prompt.ts";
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
  type Minted,
  mintInstallationToken,
  mintOwnerTokens,
  type OwnerToken,
  type Permissions,
  parseJson,
  REPOSITORY_TOKEN,
  type RepositoryCredentialSource,
  repositoryCredential,
  type TokenScope,
  uncovered,
  withOwnerTokens,
} from "./github.ts";
import { appKey, installationOn, installationsOf, storeBotUserId, storedApp } from "./github-store.ts";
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
  type OfferSent,
  supportsAntigravityGuest,
  takesPrebuildGuest,
  takesUnnamedModelGuest,
  withReportedHealth,
} from "./hosts";
import { newId } from "./id.ts";
import type { Env } from "./index";
import { keyStoreOf } from "./key-store.ts";
import { metricSink } from "./metrics-sink.ts";
import { CHANGE_MERGED_METRIC, changeMergedPointOf } from "./metrics-store.ts";
import { reportingRows } from "./operation-rows.ts";
import {
  CREATED_ORDER,
  keyset,
  orderedBy,
  PAGE_LIMIT,
  pageItems,
  pageOf,
  searched,
  TIMESTAMP_ORDER,
  textMatches,
} from "./paging.ts";
import { personaFileKey, sha256Hex } from "./persona-files";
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
import { bootChoice, checkoutLayer, type LayerAbsence, PREBUILD_ARCHITECTURE } from "./prebuild-rules.ts";
import { signerOf } from "./presign";
import { cancelWakes } from "./rate-limit-wake.ts";
import {
  bootArchitectures,
  bootFor,
  bootImage,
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
import { queueSnapshotDeletions } from "./session-archive.ts";
import {
  isLifecycleStep,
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
import { STEER_CONNECTOR_ID, STEER_SETTINGS_PATH, steerSettings } from "./steer.ts";
import { storageFailed } from "./storage.ts";
import { clearSupersededFailure, forgetSupervisorUpdates, type SupervisorUpdateMessage } from "./supervisor-updates";
import { armTenantAlarm } from "./tenant-alarm.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import { appendEvent, type NewTenantEvent } from "./tenant-events.ts";
import {
  chunkKey,
  chunksAfter,
  deleteTranscript,
  encodeChunk,
  firstChunkAfter,
  type TranscriptCursor,
  type TranscriptLine,
  transcriptBatchFrame,
  transcriptPrefix,
} from "./transcript";
import { advancesStreak as reasonAdvancesStreak } from "./turn-failures.ts";
import { cancelResend, pendingResend, scheduleResend } from "./turn-resend.ts";
import { mintTurnToken, TUMPEL_CONNECTOR_ID, TURN_TOKEN_SIGNING_PURPOSE } from "./turn-token.ts";

export type Session = z.infer<typeof SessionSchema>;
export type Turn = z.infer<typeof TurnSchema>;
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
type SessionTagsPatch = z.infer<typeof SessionTagsPatchSchema>;
type PatchTags = z.infer<typeof PatchSessionTagsResultSchema>["tagged"];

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
    NoPrebuildYet: `the prebuild configuration of ${repository} is Active but has no successful prebuild yet`,
    NoPrebuildRequested: "the session started with noPrebuild, so every box it boots takes the plain base image",
  };
  return details[reason];
};

type ReadToken = { kind: "Token"; token: string } | { kind: "Refused"; detail: string };

export type Started<T> =
  | { kind: "Started"; started: T }
  | { kind: "Draining" }
  | { kind: "Unplaced"; hosts: Unplaceable[] }
  | { kind: "NeverPlaceable"; cause: NeverPlaceableCause }
  | { kind: "ConnectorDisconnected"; names: string[] }
  | ReleaseUnreadable
  | StartPrebuildRefused;

export type SessionStarted<T> =
  | Started<T>
  | z.infer<typeof SessionTagsOverLimitSchema>
  | SecretSetUnionRefused
  | { kind: "CredentialRefused"; personaId: string; refusal: CredentialRefusal | ModelRefusal };

type ImageLookup = { kind: "Read"; image: ImageAvailability } | ReleaseUnreadable;

export type Sent =
  | { kind: "Sent"; turn: Turn }
  | { kind: "Draining" }
  | { kind: "Stranded"; missingTurnIds: string[] }
  | { kind: "Unplaced"; hosts: Unplaceable[] }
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
type SteerState = Steer["state"];
export type SteerSent =
  | { kind: "Sent"; steer: Steer }
  | { kind: "NotFound" }
  | { kind: "NotRunning"; state: Turn["state"] }
  | { kind: "Unsupported" };
export type SteersTaken = { kind: "Taken"; prompts: string[] } | { kind: "Closed" };

export type CancelTurn =
  | { kind: "Cancelled"; turn: Turn }
  | { kind: "NotFound" }
  | { kind: "NotWaiting"; state: Turn["state"] };

export type Stop =
  | { kind: "Stopping"; session: Session }
  | { kind: "NotFound" }
  | { kind: "InFlight"; turnId: string }
  | { kind: "Archived" };

export type Archive =
  | { kind: "Archived"; session: Session }
  | { kind: "NotFound" }
  | { kind: "NotStopped"; state: SessionState };

export type SessionDeleted = { kind: "Deleted"; triggerIds: string[] } | Exclude<Archive, { kind: "Archived" }>;

type UnheldTurnRow = {
  turn_id: string;
  session_id: string;
  host_id: string;
  box_id: string;
  state: string;
  offer_sent: number;
  unheld_heartbeats: number;
  warm: number;
};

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
  box_disk_mib: number;
  box_retention: BoxRetention;
  created_at: number;
  updated_at: number;
};

type SessionViewRow = SessionRow & {
  last_turn_id: string;
  last_turn_host_id: string;
  last_turn_box_id: string;
  last_turn_prompt: string;
  last_turn_goal: string | null;
  last_turn_warning: string | null;
  last_turn_state: string;
  last_turn_offer_sent: number;
  last_turn_line_count: number;
  last_turn_created_at: number;
  last_turn_at: number;
  last_turn_reason: string | null;
  last_turn_detail: string | null;
  last_turn_failed_at: string | null;
  issue_number: number | null;
  issue_title: string | null;
  issue_html_url: string | null;
  issue_branch: string | null;
  spine_item: string | null;
  tags: string;
  origin_session_id: string | null;
  origin_turn_id: string | null;
  origin_trigger_id: string | null;
  origin_delivery_id: string | null;
  image_kind: string | null;
  image_digest: string | null;
  image_harness_layer_digest: string | null;
  layer_reason: string | null;
  layer_detail: string | null;
  layer_prebuild_id: string | null;
  layer_digest: string | null;
  layer_key_input_digest: string | null;
  layer_checkout_digest: string | null;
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
};

type PendingRow = {
  session_id: string;
  line_seq: number;
  turn_id: string;
  text: string;
  created_at: number;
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

type RunningTail = { span: TurnSpan | null; last: number };

type EndedTranscript = { lineCount: number; lastLineSeq: number };

const withChunk = (tail: RunningTail, first: number, last: number): RunningTail => ({
  span:
    tail.span === null
      ? { first, last }
      : { first: Math.min(tail.span.first, first), last: Math.max(tail.span.last, last) },
  last: Math.max(tail.last, last),
});

const linesIn = (tail: RunningTail): number => (tail.span === null ? 0 : tail.span.last - tail.span.first + 1);

const { snapshots: snapshotTable, snapshotRequests, snapshotFailures, turns, turnCancels, turnFolds } = tenantSchema;
const snapshotDownloadColumns = {
  snapshotId: snapshotTable.snapshotId,
  snapshotSeq: snapshotTable.snapshotSeq,
  storageKey: snapshotTable.storageKey,
};

type StoredSnapshotRow = Pick<typeof snapshotTable.$inferSelect, keyof typeof snapshotDownloadColumns>;

type ImageRow = { kind: string; digest: string | null; harness_layer_digest: string | null };

type SnapshotOutcomeRow = StoredSnapshotRow & {
  sessionId: string;
  boxId: string;
  turnId: string;
  sizeBytes: number | null;
  reason: string | null;
  detail: string | null;
  failedAt: string | null;
  createdAt: number;
  updatedAt: number;
};

type SnapshotRequestRow = Omit<typeof snapshotRequests.$inferSelect, "createdAt">;

const { sessions, sessionBoxMemory, sessionBoxDisk, sessionBoxRetention } = tenantSchema;
const listedSession = alias(sessions, "s");
const listedTurn = alias(tenantSchema.turns, "t");
const listedIssue = alias(tenantSchema.sessionIssues, "i");
const listedTrigger = alias(tenantSchema.sessionTriggerOrigins, "g");
const sessionRetention = query<BoxRetention>`coalesce(${sessionBoxRetention.boxRetention}, 'Auto')`;
const sessionColumns = {
  session_id: listedSession.sessionId,
  name: listedSession.name,
  principal_id: listedSession.principalId,
  host_id: listedSession.hostId,
  box_id: listedSession.boxId,
  persona_id: listedSession.personaId,
  repository: listedSession.repository,
  harness: listedSession.harness,
  harness_version: listedSession.harnessVersion,
  model: listedSession.model,
  model_source: query<ModelSource>`${listedSession.modelSource}`,
  state: listedSession.state,
  last_line_seq: listedSession.lastLineSeq,
  endpoint: listedSession.endpoint,
  box_memory_mib: query<number>`coalesce(${sessionBoxMemory.boxMemoryMib}, ${listedSession.boxMemoryMib})`,
  box_disk_mib: query<number>`coalesce(${sessionBoxDisk.boxDiskMib}, ${listedSession.boxDiskMib})`,
  box_retention: sessionRetention,
  created_at: listedSession.createdAt,
  updated_at: listedSession.updatedAt,
};

const selectSessions = (db: DurableDb<typeof tenantSchema>) =>
  db
    .select(sessionColumns)
    .from(listedSession)
    .leftJoin(sessionBoxMemory, eq(sessionBoxMemory.sessionId, listedSession.sessionId))
    .leftJoin(sessionBoxDisk, eq(sessionBoxDisk.sessionId, listedSession.sessionId))
    .leftJoin(sessionBoxRetention, eq(sessionBoxRetention.sessionId, listedSession.sessionId));

const sessionLatestTurn = (db: DurableDb<typeof tenantSchema>): SQL => {
  const { turnFolds, turns } = tenantSchema;
  const recent = alias(turns, "v");
  const latest = db
    .select({ turnId: recent.turnId })
    .from(recent)
    .where(
      and(
        eq(recent.sessionId, listedSession.sessionId),
        notInArray(recent.turnId, db.select({ turnId: turnFolds.turnId }).from(turnFolds)),
      ),
    )
    .orderBy(desc(recent.createdAt), desc(recent.turnId))
    .limit(1);
  return eq(listedTurn.turnId, latest);
};

const selectSessionView = (db: DurableDb<typeof tenantSchema>) => {
  const {
    turnGoals,
    turnWarnings,
    turnFailures,
    sessionTags,
    sessionOrigins,
    turnFullImages,
    turnLayeredImages,
    sessionPrebuildAbsences,
    sessionPrebuildBoots,
    sessionPrebuildCheckouts,
    sessionSpineItems,
  } = tenantSchema;
  const tags = db
    .select({ tags: query<string>`json_group_array(${sessionTags.tag})` })
    .from(sessionTags)
    .where(eq(sessionTags.sessionId, listedSession.sessionId));
  return db
    .select({
      ...sessionColumns,
      last_turn_id: listedTurn.turnId,
      last_turn_host_id: listedTurn.hostId,
      last_turn_box_id: listedTurn.boxId,
      last_turn_prompt: listedTurn.prompt,
      last_turn_goal: turnGoals.goal,
      last_turn_warning: turnWarnings.warning,
      last_turn_state: listedTurn.state,
      last_turn_offer_sent: listedTurn.offerSent,
      last_turn_line_count: listedTurn.lineCount,
      last_turn_created_at: listedTurn.createdAt,
      last_turn_at: listedTurn.updatedAt,
      last_turn_reason: turnFailures.reason,
      last_turn_detail: turnFailures.detail,
      last_turn_failed_at: turnFailures.failedAt,
      issue_number: listedIssue.issueNumber,
      issue_title: listedIssue.title,
      issue_html_url: listedIssue.htmlUrl,
      issue_branch: listedIssue.branch,
      spine_item: sessionSpineItems.spineItem,
      tags: query<string>`(${tags})`,
      origin_session_id: sessionOrigins.originSessionId,
      origin_turn_id: sessionOrigins.originTurnId,
      origin_trigger_id: listedTrigger.triggerId,
      origin_delivery_id: listedTrigger.deliveryId,
      image_kind: query<
        string | null
      >`case when ${turnFullImages.turnId} is not null then 'Full' when ${turnLayeredImages.turnId} is not null then 'Layered' end`,
      image_digest: query<
        string | null
      >`coalesce(${turnFullImages.guestImageDigest}, ${turnLayeredImages.baseImageDigest})`,
      image_harness_layer_digest: turnLayeredImages.harnessLayerDigest,
      layer_reason: sessionPrebuildAbsences.reason,
      layer_detail: sessionPrebuildAbsences.detail,
      layer_prebuild_id: sessionPrebuildBoots.prebuildId,
      layer_digest: sessionPrebuildBoots.layerDigest,
      layer_key_input_digest: sessionPrebuildBoots.keyInputDigest,
      layer_checkout_digest: sessionPrebuildCheckouts.inputDigest,
    })
    .from(listedSession)
    .innerJoin(listedTurn, sessionLatestTurn(db))
    .leftJoin(listedIssue, eq(listedIssue.sessionId, listedSession.sessionId))
    .leftJoin(listedTrigger, eq(listedTrigger.sessionId, listedSession.sessionId))
    .leftJoin(sessionBoxMemory, eq(sessionBoxMemory.sessionId, listedSession.sessionId))
    .leftJoin(sessionBoxDisk, eq(sessionBoxDisk.sessionId, listedSession.sessionId))
    .leftJoin(sessionBoxRetention, eq(sessionBoxRetention.sessionId, listedSession.sessionId))
    .leftJoin(sessionSpineItems, eq(sessionSpineItems.sessionId, listedSession.sessionId))
    .leftJoin(turnGoals, eq(turnGoals.turnId, listedTurn.turnId))
    .leftJoin(turnWarnings, eq(turnWarnings.turnId, listedTurn.turnId))
    .leftJoin(turnFailures, eq(turnFailures.turnId, listedTurn.turnId))
    .leftJoin(sessionOrigins, eq(sessionOrigins.sessionId, listedSession.sessionId))
    .leftJoin(turnFullImages, eq(turnFullImages.turnId, listedTurn.turnId))
    .leftJoin(turnLayeredImages, eq(turnLayeredImages.turnId, listedTurn.turnId))
    .leftJoin(sessionPrebuildAbsences, eq(sessionPrebuildAbsences.sessionId, listedSession.sessionId))
    .leftJoin(sessionPrebuildBoots, eq(sessionPrebuildBoots.sessionId, listedSession.sessionId))
    .leftJoin(sessionPrebuildCheckouts, eq(sessionPrebuildCheckouts.sessionId, sessionPrebuildBoots.sessionId));
};

const ON_HOST = ["Starting", "Running", "Idle", "Stopping", "Suspended"];

const dispatchedTurn = (): SQL | undefined => {
  const { turns } = tenantSchema;
  return or(eq(turns.state, "Running"), and(eq(turns.state, "Offered"), eq(turns.offerSent, 1)));
};
const RECALL_TOKEN_VARIABLE = "CDE_CONNECTOR_RECALL";
const RECALL_ENDPOINT_VARIABLE = "RECALL_ENDPOINT";
const UNTYPED_PERSONA_FILE = "application/octet-stream";
const IN_FLIGHT = ["Offered", "Running"];
const MIB = 1024 ** 2;

const earlierInFlight = (db: DurableDb<typeof tenantSchema>): SQL => {
  const earlier = alias(turns, "earlier");
  return exists(
    db
      .select({ turnId: earlier.turnId })
      .from(earlier)
      .where(
        and(
          eq(earlier.sessionId, turns.sessionId),
          inArray(earlier.state, IN_FLIGHT),
          query`(${earlier.createdAt}, ${rowId(earlier)}) < (${turns.createdAt}, ${rowId(turns)})`,
        ),
      ),
  );
};

const turnBudgetStart = (db: DurableDb<typeof tenantSchema>): SQL<number> => {
  const ended = alias(turns, "ended");
  const latest = db
    .select({ updatedAt: max(ended.updatedAt) })
    .from(ended)
    .where(
      and(
        eq(ended.sessionId, turns.sessionId),
        notInArray(ended.state, IN_FLIGHT),
        query`(${ended.createdAt}, ${ended.turnId}) < (${turns.createdAt}, ${turns.turnId})`,
      ),
    );
  return query<number>`max(${turns.createdAt}, coalesce(${latest}, 0))`;
};

export type TenantHostMessage = Exclude<HostMessage, SupervisorUpdateMessage>;
export type SessionHostMessage = Exclude<TenantHostMessage, { type: "ClaudeSetupBoxUrl" | "ClaudeSetupBoxFailed" }>;
type RestoreChunks = Extract<SessionHostMessage, { type: "RestoreChunks" }>;
type CloneFailed = Extract<SessionHostMessage, { type: "TurnRepositoryCloneFailed" }>;
type TurnFailed = Extract<SessionHostMessage, { type: "TurnFailed" }>;
type TurnClaim = Extract<SessionHostMessage, { type: "TurnClaim" }>;
type TurnEvent = Extract<
  SessionHostMessage,
  { type: "TurnImageFetching" | "TurnRepositoryReady" | "TurnLines" | "TurnComplete" }
>;
type RestoreDownloads = Extract<StoredControlMessage, { type: "RestoreDownloads" }>;
type StoredTurnOffer = Extract<StoredControlMessage, { type: "TurnOffer" }>;
type SnapshotNotStored = Extract<StoredControlMessage, { type: "SnapshotNotStored" }>;
type Handoff = { hostId: string; offer: StoredTurnOffer };
type TurnHandoff = Handoff & { type: "TurnHandoff" };
type StaleHosts = ReadonlyMap<string, number>;
const NONE_STALE: StaleHosts = new Map();
const UNKNOWN_SESSION_STATES: readonly string[] = ["Starting", "Running", "Idle", "Stopping"];
type ColdSessionState = "Stopped" | "Suspended" | "Archived";
type Placed = Pick<SessionRow, "host_id" | "box_id">;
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

const startedByOf = (row: SessionViewRow): SessionStartedBy => {
  if (row.origin_trigger_id !== null && row.origin_delivery_id !== null) {
    return { kind: "Trigger", triggerId: row.origin_trigger_id, deliveryId: row.origin_delivery_id };
  }
  if (row.origin_session_id !== null && row.origin_turn_id !== null) {
    return { kind: "Turn", sessionId: row.origin_session_id, turnId: row.origin_turn_id };
  }
  return { kind: "Person", principalId: row.principal_id };
};

const toTurnImage = (row: ImageRow): TurnImage =>
  TurnImageSchema.parse(
    row.kind === "Full"
      ? { kind: "Full", guestImageDigest: row.digest }
      : { kind: "Layered", baseImageDigest: row.digest, harnessLayerDigest: row.harness_layer_digest },
  );

const toSession = (tenantId: string, row: SessionViewRow, stale: StaleHosts): Session => {
  const lastTurnImage =
    row.image_kind === null
      ? null
      : toTurnImage({
          kind: row.image_kind,
          digest: row.image_digest,
          harness_layer_digest: row.image_harness_layer_digest,
        });
  const lastTurn = toTurn(
    tenantId,
    {
      turn_id: row.last_turn_id,
      session_id: row.session_id,
      host_id: row.last_turn_host_id,
      box_id: row.last_turn_box_id,
      prompt: row.last_turn_prompt,
      goal: row.last_turn_goal,
      warning: row.last_turn_warning,
      state: row.last_turn_state,
      offer_sent: row.last_turn_offer_sent,
      line_count: row.last_turn_line_count,
      created_at: row.last_turn_created_at,
      updated_at: row.last_turn_at,
      reason: row.last_turn_reason,
      detail: row.last_turn_detail,
      failed_at: row.last_turn_failed_at,
    },
    lastTurnImage,
    stale,
  );
  const heardAt = UNKNOWN_SESSION_STATES.includes(row.state) ? stale.get(row.host_id) : undefined;
  return SessionSchema.parse({
    sessionId: row.session_id,
    ...(row.name === null || row.state === "Archived" ? {} : { name: row.name }),
    tenantId,
    principalId: row.principal_id,
    startedBy: startedByOf(row),
    tags: JSON.parse(row.tags).sort(),
    hostId: row.host_id,
    boxId: row.box_id,
    personaId: row.persona_id,
    repository: row.repository,
    origin:
      row.issue_number === null
        ? { kind: "Prompt" }
        : {
            kind: "Issue",
            issueNumber: row.issue_number,
            title: row.issue_title,
            htmlUrl: row.issue_html_url,
            branch: row.issue_branch,
          },
    spineItem: row.spine_item ?? undefined,
    harness: row.harness,
    harnessVersion: row.harness_version,
    model: namedModel(row) ?? undefined,
    boxRetention: row.box_retention,
    ...(heardAt === undefined ? { state: row.state } : { state: "Unknown", heardAt: iso(heardAt) }),
    lastTurnId: row.last_turn_id,
    lastTurnState: lastTurn.state,
    lastTurnAt: new Date(row.last_turn_at).toISOString(),
    lastTurn,
    lastTurnImage: lastTurnImage ?? undefined,
    prebuildLayer: prebuildLayerOf(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
};

const prebuildLayerOf = (row: SessionViewRow): z.infer<typeof SessionPrebuildLayerSchema> | undefined => {
  if (row.layer_reason !== null)
    return SessionPrebuildLayerSchema.parse({ layer: "None", reason: row.layer_reason, detail: row.layer_detail });
  if (
    row.layer_checkout_digest === null ||
    row.layer_prebuild_id === null ||
    row.layer_digest === null ||
    row.layer_key_input_digest === null
  )
    return undefined;
  const booted = {
    prebuildId: row.layer_prebuild_id,
    layerDigest: row.layer_digest,
    keyInputDigest: row.layer_key_input_digest,
  };
  return checkoutLayer(booted, row.layer_checkout_digest);
};

const unknownTurnDetail = (hostId: string, heardAt: number): string =>
  `host ${hostId} has not reported to the control plane since ${iso(heardAt)}, so the state of this turn is unknown until it reports again; check that its supervisor runs and reaches the control plane`;

const turnState = (row: Omit<TurnRow, keyof RunModel>, stale: StaleHosts): Record<string, unknown> => {
  const heardAt = IN_FLIGHT.includes(row.state) ? stale.get(row.host_id) : undefined;
  if (heardAt !== undefined)
    return { state: "Unknown", heardAt: iso(heardAt), detail: unknownTurnDetail(row.host_id, heardAt) };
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

const toTurn = (
  tenantId: string,
  row: Omit<TurnRow, keyof RunModel>,
  image: TurnImage | null,
  stale: StaleHosts,
): Turn =>
  TurnSchema.parse({
    turnId: row.turn_id,
    tenantId,
    sessionId: row.session_id,
    boxId: row.box_id,
    prompt: row.prompt,
    ...(row.goal === null ? {} : { goal: row.goal }),
    ...turnState(row, stale),
    lineCount: row.line_count,
    image: image ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

type FleetHost = HostRecord & { antigravityGuest: boolean; unnamedModelGuest: boolean };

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
  start: AdmittedStart;
};

type StartNotAdmitted = Exclude<SessionStarted<never>, { kind: "Started" | "Unplaced" }>;

type QueuedStart = AdmittedStart & { boxId: string; issue: IssueOfSession | null };

type QueuedStartRow = { session_id: string; turn_id: string; input: string; created_at: number };

type QueuedStartView = QueuedStartRow & {
  failure_reason: string | null;
  failure_detail: string | null;
  failed_at: string | null;
};

type QueuedAttempt = { session: SessionRow; start: QueuedStart };

type QueuedSendRow = { turn_id: string; send: string; caller: string; created_at: number };

type QueuedRead = { session: Session; turns: Turn[] };

const startRow = (sessionId: string, start: AdmittedStart, hostId: string, boxId: string, now: number): SessionRow => ({
  session_id: sessionId,
  name: null,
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
  box_disk_mib: start.box.boxDiskMib,
  box_retention: start.boxRetention,
  created_at: now,
  updated_at: now,
});

type AttemptTarget = { kind: "Warm" } | { kind: "Placed"; host: HostRecord; boxId: string };

type Drain = { reads: DrainReads | null; refused: Set<string>; evicts: boolean };

const DISPATCH_ATTEMPTS = 2;

const newDrain = (): Drain => ({ reads: null, refused: new Set(), evicts: true });

const undelivered = (host: string, sent: Exclude<OfferSent, "Sent">): [TurnFailureReason, string] => {
  if (sent === "Incompatible")
    return [
      "HostUpdating",
      `host ${host} cannot run Antigravity on its current connection; update the supervisor and send the turn again`,
    ];
  if (sent === "Offline")
    return [
      "Undelivered",
      `host ${host} is offline, so the turn never reached it; check that its supervisor runs, then send the turn again`,
    ];
  return [
    "HostDegraded",
    `host ${host} missed its heartbeat and counts as Degraded, so the turn never reached it; check that its supervisor runs and reaches the control plane, then send the turn again`,
  ];
};

const offerPrompt = (harness: string, turn: TurnRow): string => {
  if (turn.goal === null) return turn.prompt;
  const goalFold = GOAL_FOLDS.get(harness);
  if (goalFold === undefined) throw new Error(`turn ${turn.turn_id} carries a goal, and ${harness} takes none`);
  return goalFold.fold(turn.prompt, turn.goal, GOAL_TURN_CAP);
};

const toSnapshot = (tenantId: string, row: SnapshotOutcomeRow): Snapshot =>
  SnapshotSchema.parse({
    snapshotId: row.snapshotId,
    tenantId,
    sessionId: row.sessionId,
    boxId: row.boxId,
    turnId: row.turnId,
    snapshotSeq: row.snapshotSeq,
    storageKey: row.storageKey,
    outcome:
      row.sizeBytes !== null
        ? { state: "Stored", uploadedBytes: row.sizeBytes }
        : { state: "Failed", reason: row.reason, detail: row.detail, failedAt: row.failedAt },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

const toLine = (tenantId: string, row: PendingRow): TranscriptLine =>
  TranscriptLineSchema.parse({
    sessionId: row.session_id,
    lineSeq: row.line_seq,
    tenantId,
    turnId: row.turn_id,
    text: row.text,
    createdAt: row.created_at,
  });

const iso = (at: number): string => new Date(at).toISOString();

const boxSizeOf = (session: SessionRow): BoxSize => ({
  boxMemoryMib: session.box_memory_mib,
  boxDiskMib: session.box_disk_mib,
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
  private readonly dispatchingOffers = new Set<string>();
  protected readonly refusedTurns = new Map<string, Set<string>>();

  protected abstract storedConnectorToken(connectorId: string, now: number): Promise<string | null>;

  protected abstract setupBuild(sessionId: string): SetupBuild | null;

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
  private readonly deleting = new Map<string, Promise<SessionDeleted>>();

  protected async armAlarm(sendingTurnId?: string, pushRecoveryAt?: number): Promise<void> {
    const storage = this.ctx.storage;
    await armTenantAlarm(storage, sendingTurnId, pushRecoveryAt);
  }

  protected async flushSnapshotDeletions(tenantId: string, now: number): Promise<boolean> {
    let touched = true;
    try {
      touched = await queueSnapshotDeletions(this.ctx.storage, this.env.SESSION_ARCHIVE, tenantId, now);
      return touched;
    } finally {
      if (touched) await this.armAlarm();
    }
  }

  private sessionRow(sessionId: string): SessionRow | null {
    return (
      selectSessions(durableDb(this.ctx.storage, tenantSchema)).where(eq(listedSession.sessionId, sessionId)).get() ??
      null
    );
  }

  private rememberTail(turnId: string, tail: Promise<RunningTail>): Promise<RunningTail> {
    this.runningTails.set(turnId, tail);
    const forget = (): void => {
      if (this.runningTails.get(turnId) === tail) this.runningTails.delete(turnId);
    };
    tail.then(undefined, forget);
    return tail;
  }

  private runningTail(tenantId: string, turn: TurnRow): Promise<RunningTail> {
    return this.runningTails.get(turn.turn_id) ?? this.rememberTail(turn.turn_id, this.listRunningTail(tenantId, turn));
  }

  private async listRunningTail(tenantId: string, turn: TurnRow): Promise<RunningTail> {
    const session = this.sessionRow(turn.session_id);
    if (session === null) throw new Error(`turn ${turn.turn_id} runs in session ${turn.session_id}, which is gone`);
    const chunks = await chunksAfter(
      this.env.STORE,
      transcriptPrefix(tenantId, turn.session_id),
      session.last_line_seq,
    );
    let tail: RunningTail = { span: null, last: session.last_line_seq };
    for (const chunk of chunks) {
      tail =
        chunk.turnId === turn.turn_id
          ? withChunk(tail, chunk.firstLineSeq, chunk.lastLineSeq)
          : { span: tail.span, last: Math.max(tail.last, chunk.lastLineSeq) };
    }
    return tail;
  }

  private async lineCount(tenantId: string, turn: TurnRow): Promise<number> {
    if (turn.state !== "Running") return turn.line_count;
    return linesIn(await this.runningTail(tenantId, turn));
  }

  private async lastLineSeq(tenantId: string, session: SessionRow, turn: TurnRow): Promise<number> {
    if (turn.state !== "Running") return session.last_line_seq;
    return (await this.runningTail(tenantId, turn)).last;
  }

  private async endedTranscript(tenantId: string, turn: TurnRow): Promise<EndedTranscript> {
    if (turn.state !== "Running") {
      const session = this.sessionRow(turn.session_id);
      if (session === null) throw new Error(`turn ${turn.turn_id} ends in session ${turn.session_id}, which is gone`);
      return { lineCount: turn.line_count, lastLineSeq: session.last_line_seq };
    }
    const tail = await this.runningTail(tenantId, turn);
    return { lineCount: linesIn(tail), lastLineSeq: tail.last };
  }

  private presentSession(tenantId: string, sessionId: string): Session {
    const session = this.getSession(tenantId, sessionId);
    if (session === null) throw new Error(`session ${sessionId} vanished while it was read back`);
    return session;
  }

  private selectTurns() {
    const { sessions, turnFailures, turnGoals, turnModels, turnWarnings } = tenantSchema;
    return durableDb(this.ctx.storage, tenantSchema)
      .select({
        turn_id: turns.turnId,
        session_id: turns.sessionId,
        host_id: turns.hostId,
        box_id: turns.boxId,
        prompt: turns.prompt,
        goal: turnGoals.goal,
        model: query<string>`COALESCE(${turnModels.model}, ${sessions.model})`,
        model_source: query<ModelSource>`COALESCE(${turnModels.modelSource}, ${sessions.modelSource})`,
        warning: turnWarnings.warning,
        state: turns.state,
        offer_sent: turns.offerSent,
        line_count: turns.lineCount,
        created_at: turns.createdAt,
        updated_at: turns.updatedAt,
        reason: turnFailures.reason,
        detail: turnFailures.detail,
        failed_at: turnFailures.failedAt,
      })
      .from(turns)
      .innerJoin(sessions, eq(sessions.sessionId, turns.sessionId))
      .leftJoin(turnFailures, eq(turnFailures.turnId, turns.turnId))
      .leftJoin(turnGoals, eq(turnGoals.turnId, turns.turnId))
      .leftJoin(turnModels, eq(turnModels.turnId, turns.turnId))
      .leftJoin(turnWarnings, eq(turnWarnings.turnId, turns.turnId));
  }

  private turnRow(turnId: string): TurnRow | null {
    return this.selectTurns().where(eq(turns.turnId, turnId)).get() ?? null;
  }

  private inFlightTurns(sessionId: string): { turn_id: string; state: string; offer_sent: number }[] {
    return durableDb(this.ctx.storage, tenantSchema)
      .select({ turn_id: turns.turnId, state: turns.state, offer_sent: turns.offerSent })
      .from(turns)
      .where(and(eq(turns.sessionId, sessionId), inArray(turns.state, IN_FLIGHT)))
      .orderBy(asc(turns.createdAt), asc(rowId(turns)))
      .all();
  }

  private latestTurn(sessionId: string, state: string | null): TurnRow | null {
    const db = durableDb(this.ctx.storage, tenantSchema);
    return (
      this.selectTurns()
        .where(
          and(
            eq(turns.sessionId, sessionId),
            state === null ? undefined : eq(turns.state, state),
            notInArray(turns.turnId, db.select({ turnId: turnFolds.turnId }).from(turnFolds)),
            or(notInArray(turns.state, IN_FLIGHT), not(earlierInFlight(db))),
          ),
        )
        .orderBy(desc(turns.createdAt), desc(rowId(turns)))
        .limit(1)
        .get() ?? null
    );
  }

  private lastRanTurn(sessionId: string): TurnRow | null {
    const db = durableDb(this.ctx.storage, tenantSchema);
    return (
      this.selectTurns()
        .where(
          and(
            eq(turns.sessionId, sessionId),
            notInArray(turns.turnId, db.select({ turnId: turnFolds.turnId }).from(turnFolds)),
            or(eq(turns.offerSent, 1), inArray(turns.state, ["Running", "Completed"])),
          ),
        )
        .orderBy(desc(turns.createdAt), desc(rowId(turns)))
        .limit(1)
        .get() ?? null
    );
  }

  private setSessionState(sessionId: string, state: SessionState, now: number): void {
    const { sessions } = tenantSchema;
    durableDb(this.ctx.storage, tenantSchema)
      .update(sessions)
      .set({ state, updatedAt: now })
      .where(eq(sessions.sessionId, sessionId))
      .run();
    this.sessionEntered(sessionId, state, now);
  }

  protected appendEvent(event: NewTenantEvent, now: number): number {
    this.eventsAppended = true;
    return appendEvent(this.ctx.storage, event, now);
  }

  protected offeredPrompt(harness: string, turn: TurnRow): OfferedPrompt {
    return { kind: "Composed", prompt: offerPrompt(harness, turn) };
  }

  protected fragmentPrompt(turn: TurnRow): FragmentPrompt {
    return { kind: "Composed", prompt: turn.prompt };
  }

  protected promptSource(_turnId: string): string {
    return "a send";
  }

  private foldedPrompt(harness: string, head: TurnRow, next: () => FoldCandidate | null): OfferedPrompt {
    const own = this.offeredPrompt(harness, { ...head, goal: null });
    if (own.kind === "Uncomposable") return own;
    const limit =
      (head.goal === null ? undefined : GOAL_FOLDS.get(harness)?.limit) ?? TurnOfferSchema.shape.prompt.maxLength;
    if (limit === null) throw new Error("the turn offer schema sets no prompt limit");
    const prompt = foldPrompts(
      { turnId: head.turn_id, source: this.promptSource(head.turn_id), prompt: own.prompt, goal: null },
      next,
      (merged) => offerPrompt(harness, { ...head, prompt: merged }),
      limit,
    );
    return { kind: "Composed", prompt };
  }

  private fold(harness: string, head: TurnRow, waiting: boolean): OfferedPrompt {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const now = Date.now();
    const detail = `This prompt was folded into turn ${head.turn_id}, which runs it with the prompts queued beside it. Read turn ${head.turn_id} for the outcome.`;
    const recorded = db
      .select({ turn_id: turnFolds.turnId })
      .from(turnFolds)
      .innerJoin(turns, eq(turns.turnId, turnFolds.turnId))
      .where(eq(turnFolds.headTurnId, head.turn_id))
      .orderBy(asc(turns.createdAt), asc(rowId(turns)))
      .all();
    const previous = alias(turns, "previous");
    let at = 0;
    let kept = 0;
    let behind = head.turn_id;
    const prompt = this.foldedPrompt(harness, head, () => {
      const folded = recorded[at];
      at += 1;
      if (folded !== undefined) {
        const turn = this.turnRow(folded.turn_id);
        if (turn === null)
          throw new Error(`turn ${folded.turn_id} was folded into turn ${head.turn_id} and has no row`);
        return {
          fragment: {
            turnId: turn.turn_id,
            source: this.promptSource(turn.turn_id),
            prompt: turn.prompt,
            goal: turn.goal,
          },
          accept: () => {
            kept += 1;
          },
        };
      }
      if (!waiting) return null;

      const priorOrder = db
        .select({ createdAt: previous.createdAt, row: rowId(previous) })
        .from(previous)
        .where(eq(previous.turnId, behind));
      const row = db
        .select({ turn_id: turns.turnId })
        .from(turns)
        .where(
          and(
            eq(turns.sessionId, head.session_id),
            eq(turns.state, "Offered"),
            eq(turns.offerSent, 0),
            query`(${turns.createdAt}, ${rowId(turns)}) > ${priorOrder}`,
          ),
        )
        .orderBy(asc(turns.createdAt), asc(rowId(turns)))
        .limit(1)
        .get();
      const turn = row === undefined ? null : this.turnRow(row.turn_id);
      if (turn === null || !runsAlike(turn, head)) return null;
      behind = turn.turn_id;
      const fragment = this.fragmentPrompt(turn);
      if (fragment.kind === "Uncomposable") return null;
      return {
        fragment: {
          turnId: turn.turn_id,
          source: this.promptSource(turn.turn_id),
          prompt: fragment.prompt,
          goal: turn.goal,
        },
        accept: () => {
          fragment.commit?.();
          db.insert(turnFolds).values({ turnId: turn.turn_id, headTurnId: head.turn_id }).run();
          this.writeTurnFailure(turn.session_id, turn.turn_id, "Cancelled", detail, iso(now), 0, now);
        },
      };
    });
    if (prompt.kind === "Composed" && kept < recorded.length)
      throw new Error(`turn ${head.turn_id} no longer fits the prompts folded into it`);
    return prompt;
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

  private scheduleStep(sessionId: string, state: string, now: number): void {
    const { boxSuspends, sessionLifecycleDues } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    if (state !== "Stopping") db.delete(boxSuspends).where(eq(boxSuspends.sessionId, sessionId)).run();
    const next = NEXT_STEP[state];
    if (next === undefined || this.inFlightTurns(sessionId).length > 0) {
      db.delete(sessionLifecycleDues).where(eq(sessionLifecycleDues.sessionId, sessionId)).run();
      return;
    }
    const session = this.sessionRow(sessionId);
    if (session === null) throw new Error(`session ${sessionId} entered ${state} and has no row`);
    const dueAt = now + this.resolvedLifecycle(session.persona_id)[next.timeout] * 1000;
    db.insert(sessionLifecycleDues)
      .values({ sessionId, step: next.step, dueAt })
      .onConflictDoUpdate({ target: sessionLifecycleDues.sessionId, set: { step: next.step, dueAt } })
      .run();
    this.lifecycleAlarmDirty = true;
  }

  protected abstract awaitsTurn(sessionId: string): boolean;

  protected restartStoppedTimer(sessionId: string, now: number): void {
    if (this.sessionRow(sessionId)?.state === "Stopped" && !this.awaitsTurn(sessionId))
      this.scheduleStep(sessionId, "Stopped", now);
  }

  private suspending(session: Pick<SessionRow, "session_id" | "box_id">): boolean {
    const { boxSuspends } = tenantSchema;
    return (
      durableDb(this.ctx.storage, tenantSchema)
        .select({ sessionId: boxSuspends.sessionId })
        .from(boxSuspends)
        .where(and(eq(boxSuspends.sessionId, session.session_id), eq(boxSuspends.boxId, session.box_id)))
        .get() !== undefined
    );
  }

  private markSuspend(session: Pick<SessionRow, "session_id" | "box_id">): void {
    const { boxSuspends } = tenantSchema;
    durableDb(this.ctx.storage, tenantSchema)
      .insert(boxSuspends)
      .values({ sessionId: session.session_id, boxId: session.box_id })
      .onConflictDoUpdate({ target: boxSuspends.sessionId, set: { boxId: session.box_id } })
      .run();
  }

  private sessionEntered(sessionId: string, state: SessionState, now: number, turnId?: string): void {
    this.scheduleStep(sessionId, state, now);
    this.touchDrain(sessionId);
    if (state === "Idle") {
      const settled = turnId ?? this.latestTurn(sessionId, null)?.turn_id;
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
    const { personas, sessions } = tenantSchema;
    const row = durableDb(this.ctx.storage, {})
      .select({
        personaId: personas.personaId,
        name: personas.name,
        tumpelMcp: personas.tumpelMcp,
      })
      .from(sessions)
      .innerJoin(personas, eq(personas.personaId, sessions.personaId))
      .where(eq(sessions.sessionId, sessionId))
      .get();
    if (row === undefined) return null;
    return { personaId: row.personaId, name: row.name, tumpelMcp: row.tumpelMcp === 1 };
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
      return { name: SETUP_PERSONA_NAME, ...SETUP_BOX, boxRetention: "Warm", tumpelMcp: false };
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
    return `${hostDetail}. Check that ${session.repository} exists and that the GitHub App installation or the ${token} can read it, then start a new session`;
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

  private handoverHolder(
    turnId: string,
    hostId: string,
  ):
    | {
        secretSetId: string;
        memberName: string;
        memberRevision: number;
      }
    | undefined {
    const { credentialHandoverHolders: holder, credentialHandovers: handover } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const latest = db
      .select({ id: handover.credentialHandoverId })
      .from(handover)
      .where(and(eq(handover.turnId, turnId), eq(handover.hostId, hostId)))
      .orderBy(query`${handover.createdAt} DESC, ${handover}.${query.identifier("rowid")} DESC`)
      .limit(1);
    return db
      .select({
        secretSetId: holder.secretSetId,
        memberName: holder.memberName,
        memberRevision: holder.memberRevision,
      })
      .from(holder)
      .where(eq(holder.credentialHandoverId, latest))
      .get();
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
    this.ctx.storage.transactionSync(() => {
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
      await installationsOf(this.env.DB, tenantId),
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

  protected host(hostId: string) {
    return this.env.HOST.get(this.env.HOST.idFromName(hostId));
  }

  private async offer(tenantId: string, session: SessionRow, turn: TurnRow, from: Placed = session): Promise<void> {
    await this.host(session.host_id).raiseWake();
    const runs = await this.offerModel(tenantId, turn.turn_id, session, turn);
    if (runs === null) return;
    const offered = this.ctx.storage.transactionSync(() => {
      const sent = durableDb(this.ctx.storage, tenantSchema)
        .update(turns)
        .set({ offerSent: 1, unheldHeartbeats: 0 })
        .where(and(eq(turns.turnId, turn.turn_id), eq(turns.state, "Offered"), eq(turns.offerSent, 0)))
        .returning({ turnId: turns.turnId })
        .get();
      if (sent === undefined) return null;
      const ran = this.storeRun(turn, runs);
      return { turn: ran, prompt: this.fold(session.harness, ran, true) };
    });
    if (offered === null) return;
    await this.host(session.host_id).raiseWake();
    const sent = await this.deliver(tenantId, session, offered.turn, offered.prompt);
    if (sent === "Refused") {
      const previous: "Idle" | ColdSessionState = this.boxUnborn(turn)
        ? isCold(session.state)
          ? session.state
          : "Stopped"
        : "Idle";
      const requeued = this.requeue(turn.turn_id, session, previous, from);
      if (requeued && offered.turn.model_source === "Harness") await this.runQueued(tenantId, turn.turn_id);
      return;
    }
    if (sent !== null) await this.sendSettled(tenantId, turn.turn_id, session.host_id, sent);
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
    const text = await this.env.STORE.get(personaFileKey(tenantId, file.digest))
      .then((held) => held?.text())
      .catch((error: unknown) => {
        throw new SettingsUnreadError(errorOf(error).message, { cause: error });
      });
    if (text === undefined)
      throw new SettingsUnreadError(`the store holds no bytes for ${settings.path} under digest ${file.digest}`);
    const model = modelIn(settings, text);
    return model === null ? HARNESS_DEFAULT : { model, model_source: "Persona" };
  }

  protected calledModel(sessionId: string): string | undefined {
    const runs = this.sessionRow(sessionId) ?? this.queuedModel(sessionId);
    return runs?.model_source === "Call" ? runs.model : undefined;
  }

  private queuedModel(sessionId: string): RunModel | null {
    const queued = this.queuedStartRow("session_id", sessionId);
    if (queued === null) return null;
    const named = this.queuedSends(sessionId).flatMap((send) => {
      const { model }: TurnSend = JSON.parse(send.send);
      return model === undefined ? [] : [model];
    });
    const model = named.at(-1);
    return model === undefined ? queued.session : { model, model_source: "Call" };
  }

  private async offerModel(
    tenantId: string,
    turnId: string,
    session: SessionRow,
    { model, model_source }: RunModel,
  ): Promise<RunModel | null> {
    if (model_source === "Call") return { model, model_source };
    return this.followedModel(tenantId, session.persona_id, session.harness).catch(async (error: unknown) => {
      const detail = `the control plane could not read the persona's harness settings file: ${errorOf(error).message}; send the turn again`;
      const now = Date.now();
      this.failQueued(turnId, "StorageFailed", detail, now);
      const claimed = durableDb(this.ctx.storage, tenantSchema)
        .update(turns)
        .set({ offerSent: 1, unheldHeartbeats: 0 })
        .where(
          and(
            eq(turns.turnId, turnId),
            eq(turns.hostId, session.host_id),
            eq(turns.boxId, session.box_id),
            eq(turns.state, "Offered"),
            eq(turns.offerSent, 0),
          ),
        )
        .returning({ turnId: turns.turnId })
        .get();
      const state = isCold(session.state) ? session.state : "Idle";
      if (claimed !== undefined) await this.failTurn(tenantId, turnId, "StorageFailed", detail, iso(now), state);
      return null;
    });
  }

  private storeRun(turn: TurnRow, runs: RunModel): TurnRow {
    if (turn.model === runs.model && turn.model_source === runs.model_source) return turn;
    const { sessions, turnModels } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const run = { model: runs.model, modelSource: runs.model_source };
    const moved = db
      .update(turnModels)
      .set(run)
      .where(eq(turnModels.turnId, turn.turn_id))
      .returning({ turnId: turnModels.turnId })
      .get();
    if (moved === undefined) db.update(sessions).set(run).where(eq(sessions.sessionId, turn.session_id)).run();
    return { ...turn, ...runs };
  }

  private async deliver(
    tenantId: string,
    session: SessionRow,
    turn: TurnRow,
    prompt: OfferedPrompt,
  ): Promise<OfferSent | "Refused" | null> {
    if (turn.model_source === "Harness" && !(await this.unnamedModelHost(session.host_id))) return "Refused";
    const offer = await this.composeOffer(tenantId, session, turn, prompt);
    if (offer === null) return null;
    return this.reportRefusesOffer(session.host_id) ?? this.sendOffer(turn.turn_id, session.host_id, offer);
  }

  private async dispatchOffer(tenantId: string, turnId: string, hostId: string, offer: StoredTurnOffer): Promise<void> {
    await this.sendSettled(tenantId, turnId, hostId, await this.sendOffer(turnId, hostId, offer));
  }

  private sendOffer(turnId: string, hostId: string, offer: StoredTurnOffer): Promise<OfferSent> {
    this.dispatchingOffers.add(turnId);
    return this.host(hostId)
      .send(offer)
      .finally(() => {
        this.dispatchingOffers.delete(turnId);
      });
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
      await this.sendSettled(tenantId, turn.turn_id, session.host_id, sent);
      return null;
    }
    drain.refused.add(session.host_id);
    if (!this.requeue(turn.turn_id, session, previous, from)) return null;
    if (previous !== "Idle") await this.wakeDiskShort(tenantId, [session.box_disk_mib]);
    this.drainCommitted(tenantId, drain);
    return "Requeued";
  }

  private reportRefusesOffer(hostId: string): "Refused" | "Degraded" | null {
    const { hostDrains, hostReports } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const drain = db.select({ hostId: hostDrains.hostId }).from(hostDrains).where(eq(hostDrains.hostId, hostId)).get();
    if (drain !== undefined) return "Refused";
    const row = db
      .select({ reportedHealth: hostReports.reportedHealth, present: hostReports.present })
      .from(hostReports)
      .where(eq(hostReports.hostId, hostId))
      .get();
    if (row === undefined) return null;
    if (row.reportedHealth !== "Healthy") return "Refused";
    return row.present === 0 ? "Degraded" : null;
  }

  private async offerAfter(
    tenantId: string,
    session: SessionRow,
    turn: TurnRow,
    victims: HeldBox[],
    from: Placed = session,
  ): Promise<void> {
    if (victims.length === 0) return this.offer(tenantId, session, turn, from);

    durableDb(this.ctx.storage, tenantSchema)
      .update(turns)
      .set({ offerSent: 0 })
      .where(eq(turns.turnId, turn.turn_id))
      .run();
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
    const started = this.ctx.storage.transactionSync(() => {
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
    if (heard === undefined || kind === null || this.stoppingOn(hostId)) return;
    if (kind === "Disk") {
      const [earliest] = this.retainedDisks(hostId);
      if (earliest === undefined) return;
      return this.evictBoxes(tenantId, [earliest], now);
    }
    const oldest = this.oldestIdleBox(hostId);
    if (oldest !== undefined) return this.evictBoxes(tenantId, [oldest], now);
    await this.evictRunning(tenantId, hostId, heard.memoryAvailableMib, now);
  }

  private async evictRunning(tenantId: string, hostId: string, memoryAvailableMib: number, now: number): Promise<void> {
    const { sessions } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const youngest = db
      .select({ turnId: turns.turnId, sessionId: turns.sessionId, boxId: turns.boxId })
      .from(turns)
      .innerJoin(
        sessions,
        and(
          eq(sessions.sessionId, turns.sessionId),
          eq(sessions.hostId, turns.hostId),
          eq(sessions.boxId, turns.boxId),
        ),
      )
      .where(and(eq(turns.hostId, hostId), eq(turns.state, "Running"), eq(sessions.state, "Running")))
      .orderBy(desc(turns.updatedAt), desc(turns.turnId))
      .limit(1)
      .get();
    if (youngest === undefined) return;
    const host = await this.hostName(tenantId, hostId);
    const detail = `host ${host} ran short of memory with ${memoryAvailableMib} MiB free, under the ${HOST_PRESSURE_FLOOR_MIB} MiB floor, so the control plane evicted the session's box while the turn ran; the next turn resumes from the snapshot of its work`;
    this.markSuspend({ session_id: youngest.sessionId, box_id: youngest.boxId });
    const cancel = () => this.host(hostId).send({ type: "TurnCancel", turnId: youngest.turnId });
    await this.failTurn(
      tenantId,
      youngest.turnId,
      "Evicted",
      detail,
      iso(now),
      "Stopping",
      undefined,
      undefined,
      cancel,
    );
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
    this.writeTurnFailure(sessionId, turnId, reason, fullDetail, failedAt, lineCount, now);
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
    this.appendEvent({ event: "TurnFailed", turnId, sessionId, reason, detail }, now);
    this.turnSettled({ kind: "Failed", sessionId, turnId, reason, detail, advancesStreak }, now);
  }

  protected resends(_turnId: string): boolean {
    return true;
  }

  protected survivesArchive(_turnId: string): boolean {
    return false;
  }

  protected turnSettled(_settled: TurnSettled, _now: number): void {
    return;
  }

  private failQueued(turnId: string, reason: TurnFailureReason, fullDetail: string, now: number): null {
    this.ctx.storage.transactionSync(() => {
      const { queuedStarts } = tenantSchema;
      const failed = durableDb(this.ctx.storage, tenantSchema)
        .update(queuedStarts)
        .set({ failureReason: reason, failureDetail: turnFailureDetail(fullDetail), failedAt: iso(now) })
        .where(and(eq(queuedStarts.turnId, turnId), isNull(queuedStarts.failedAt)))
        .returning({ session_id: queuedStarts.sessionId })
        .get();
      if (failed === undefined) return;
      for (const failedId of [turnId, ...this.queuedSends(failed.session_id).map((send) => send.turn_id)]) {
        this.appendTurnFailed(failed.session_id, failedId, reason, fullDetail, now, reasonAdvancesStreak(reason));
      }
    });
    return null;
  }

  private writeTurnFailure(
    sessionId: string,
    turnId: string,
    reason: TurnFailureReason,
    fullDetail: string,
    failedAt: string,
    lineCount: number,
    now: number,
  ): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    db.update(turns).set({ state: "Failed", lineCount, updatedAt: now }).where(eq(turns.turnId, turnId)).run();
    db.insert(tenantSchema.turnFailures)
      .values({ turnId, sessionId, reason, detail: turnFailureDetail(fullDetail), failedAt, createdAt: now })
      .run();
  }

  private budgetStart(turn: TurnRow): number {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const started = db
      .select({ at: turnBudgetStart(db) })
      .from(turns)
      .where(eq(turns.turnId, turn.turn_id))
      .get();
    if (started === undefined) throw new Error(`turn ${turn.turn_id} has no row to start its budget from`);
    return started.at;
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
    const now = Date.now();
    const runs = await this.offerModel(tenantId, turnId, session, turn ?? session);
    if (runs === null) return null;
    if (session.state === "Idle") {
      if (drain.refused.has(session.host_id) || this.reportRefusesOffer(session.host_id) === "Refused") return null;
      if (session.harness === "Antigravity") {
        const { hosts, usages } = await this.drainReads(tenantId, drain);
        const eligible = this.harnessHosts(session.harness, hosts, usages);
        if (!eligible.some(({ hostId }) => hostId === session.host_id)) {
          await this.sendSettled(tenantId, turnId, session.host_id, "Incompatible");
          return null;
        }
      }
      if (runs.model_source === "Harness" && !(await this.unnamedModelHost(session.host_id)))
        return this.leaveHost(tenantId, session.session_id, runs, drain, now);
      return this.commitAttempt(tenantId, session, turnId, runs, { kind: "Warm" }, drain, now);
    }
    if (!isCold(session.state)) return null;
    const image = await this.imageAvailability(session.harness, this.bootEntry(session.harness).harnessVersion, now);
    const { hosts: fleet, usages, held } = await this.drainReads(tenantId, drain);
    const hosts = this.harnessHosts(session.harness, fleet, usages);
    const currentState = this.sessionRow(session.session_id)?.state;
    const waits =
      queued === null
        ? this.turnRow(turnId)?.state === "Offered" && currentState !== undefined && isCold(currentState)
        : this.queuedAttempt(turnId) !== null;
    if (!waits) return null;
    if (image.kind === "ReleaseUnreadable") {
      if (queued !== null) return this.failQueued(turnId, "ImageNotReleased", image.detail, now);
      await this.failTurn(tenantId, turnId, "ImageNotReleased", image.detail, iso(now), session.state);
      return null;
    }
    const retained = this.retainedDisks().filter((each) => each.sessionId !== session.session_id);
    const place = (candidates: HostRecord[]) =>
      placeSession(candidates, usages, image.image, () => boxSizeOf(session), held, retained);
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
    if (this.holdsTurn(session, turnId, placement, hosts, usages, image.image, now)) return null;
    if (placement.kind === "Refused") {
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
    const { sessions } = tenantSchema;
    const stopFailed = durableDb(this.ctx.storage, tenantSchema)
      .select({ sessionId: sessions.sessionId })
      .from(sessions)
      .where(and(eq(sessions.sessionId, sessionId), exists(this.unresolvedStopFailure())))
      .get();
    const session = this.sessionRow(sessionId);
    if (session?.state !== "Idle" || stopFailed !== undefined) return null;
    await this.startBoxEviction(tenantId, session, now);
    this.drainCommitted(tenantId, drain);
    return null;
  }

  private queuedStartRow(key: "session_id" | "turn_id", id: string): (QueuedStartView & QueuedAttempt) | null {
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
    const state = row.failed_at === null ? "Stopped" : "Failed";
    return { ...row, session: { ...startRow(row.session_id, start, "", start.boxId, row.created_at), state }, start };
  }

  private queuedAttempt(turnId: string): QueuedAttempt | null {
    const queued = this.queuedStartRow("turn_id", turnId);
    return queued?.session.state === "Stopped" ? queued : null;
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
    const { queuedStarts, sessions, turns } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const hostId = target.kind === "Warm" ? session.host_id : target.host.hostId;
    const boxId = target.kind === "Warm" ? session.box_id : target.boxId;
    const previous: "Idle" | ColdSessionState =
      target.kind === "Warm" ? "Idle" : isCold(session.state) ? session.state : "Stopped";
    const moved: SessionRow = { ...session, state: "Running", host_id: hostId, box_id: boxId };
    await this.host(hostId).raiseWake();
    const committed = this.ctx.storage.transactionSync(() => {
      if (target.kind === "Placed") {
        const [usage] = this.hostUsageWithout(tenantId, session.session_id, hostId);
        if (!("evict" in placeOn(usage, target.host, boxSizeOf(session), []))) return null;
      }
      if (queued !== null) {
        const sends = this.queuedSends(session.session_id);
        const deleted = db
          .delete(queuedStarts)
          .where(and(eq(queuedStarts.turnId, turnId), isNull(queuedStarts.failedAt)))
          .returning({ turnId: queuedStarts.turnId })
          .get();
        if (deleted === undefined) return null;
        const inserted = this.insertStart({ ...moved, ...runs, updated_at: now }, turnId, queued.start, () =>
          this.recordIssue(moved.session_id, queued.start.issue),
        );

        durableDb(this.ctx.storage, tenantSchema)
          .update(turns)
          .set({ offerSent: 1 })
          .where(eq(turns.turnId, turnId))
          .run();
        const prompt = this.fold(session.harness, inserted, true);
        for (const send of sends) {
          this.newTurn(
            { ...moved, ...runs },
            hostId,
            boxId,
            JSON.parse(send.send),
            send.created_at,
            JSON.parse(send.caller),
            send.turn_id,
          );
        }
        return { prompt, turn: { ...inserted, offer_sent: 1 } };
      }
      const turn = this.turnRow(turnId);
      if (turn === null) return null;
      if (this.deleting.has(session.session_id)) return null;
      const movedSession = db
        .update(sessions)
        .set({ state: "Running", name: this.wakeName(session.session_id), hostId, boxId, updatedAt: now })
        .where(
          and(
            eq(sessions.sessionId, session.session_id),
            eq(sessions.updatedAt, session.updated_at),
            exists(
              db
                .select({ turnId: turns.turnId })
                .from(turns)
                .where(and(eq(turns.turnId, turnId), eq(turns.state, "Offered"), eq(turns.offerSent, 0))),
            ),
          ),
        )
        .returning({ sessionId: sessions.sessionId })
        .get();
      if (movedSession === undefined) return null;
      db.update(turns)
        .set({ hostId, boxId, offerSent: 1, unheldHeartbeats: 0, updatedAt: now })
        .where(eq(turns.turnId, turnId))
        .run();
      const ran = this.storeRun(turn, runs);
      return { prompt: this.fold(session.harness, ran, true), turn: ran };
    });
    if (committed === null) return null;
    await this.discardLeftDisk(session.session_id, hostId);
    await this.host(hostId).raiseWake();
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
    return this.ctx.storage.transactionSync(() => {
      const updated = durableDb(this.ctx.storage, tenantSchema)
        .update(turns)
        .set({ offerSent: 0, unheldHeartbeats: 0, updatedAt: now })
        .where(
          and(
            eq(turns.turnId, turnId),
            eq(turns.hostId, attempt.host_id),
            eq(turns.boxId, attempt.box_id),
            eq(turns.state, "Offered"),
            eq(turns.offerSent, 1),
          ),
        )
        .returning({ turnId: turns.turnId })
        .get();
      if (updated === undefined) return false;
      const { sessions } = tenantSchema;
      durableDb(this.ctx.storage, tenantSchema)
        .update(sessions)
        .set({ state: previous, hostId: restored.host_id, boxId: restored.box_id, updatedAt: now })
        .where(
          and(
            eq(sessions.sessionId, attempt.session_id),
            eq(sessions.hostId, attempt.host_id),
            eq(sessions.boxId, attempt.box_id),
          ),
        )
        .run();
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
    const { queuedStarts, sessions } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const available = db
      .select({
        turnId: turns.turnId,
        sessionId: turns.sessionId,
        queued: query<number>`0`.as("queued"),
        createdAt: turns.createdAt,
        ord: rowId(turns).as("ord"),
      })
      .from(turns)
      .innerJoin(sessions, eq(sessions.sessionId, turns.sessionId))
      .where(
        and(
          eq(turns.state, "Offered"),
          eq(turns.offerSent, 0),
          inArray(sessions.state, ["Idle", "Stopped", "Suspended", "Archived"]),
          not(earlierInFlight(db)),
        ),
      )
      .unionAll(
        db
          .select({
            turnId: queuedStarts.turnId,
            sessionId: queuedStarts.sessionId,
            queued: query<number>`1`.as("queued"),
            createdAt: queuedStarts.createdAt,
            ord: rowId(queuedStarts).as("ord"),
          })
          .from(queuedStarts)
          .where(isNull(queuedStarts.failedAt)),
      )
      .as("available");
    const tried = new Set<string>();
    for (;;) {
      const head = db
        .select({ turnId: available.turnId })
        .from(available)
        .where(
          and(
            not(inJsonList(available.turnId, [...tried])),
            sessionIds === null ? undefined : inJsonList(available.sessionId, sessionIds),
          ),
        )
        .orderBy(asc(available.createdAt), asc(available.queued), asc(available.ord))
        .limit(1)
        .get();
      if (head === undefined) return;
      tried.add(head.turnId);
      await this.runQueued(tenantId, head.turnId, drain);
    }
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
    if (placement.kind !== "Refused" || !this.fitsSomeHost(hosts, usages, image, boxSizeOf(session))) return false;
    this.ctx.storage.transactionSync(() => {
      durableDb(this.ctx.storage, tenantSchema)
        .update(turns)
        .set({ offerSent: 0, unheldHeartbeats: 0 })
        .where(and(eq(turns.turnId, turnId), eq(turns.offerSent, 1)))
        .run();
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

  private waitingTurn(hostId: string): { turn_id: string } | undefined {
    const { sessions } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    return db
      .select({ turn_id: turns.turnId })
      .from(turns)
      .crossJoin(sessions)
      .where(
        and(
          eq(sessions.sessionId, turns.sessionId),
          eq(turns.hostId, hostId),
          eq(turns.state, "Offered"),
          eq(turns.offerSent, 0),
          eq(sessions.hostId, turns.hostId),
          eq(sessions.boxId, turns.boxId),
          inArray(sessions.state, ["Starting", "Running"]),
          not(earlierInFlight(db)),
        ),
      )
      .orderBy(asc(turns.createdAt), asc(rowId(turns)))
      .limit(1)
      .get();
  }

  private async offerRoomed(tenantId: string, hostId: string, onShort: "Wait" | "Release"): Promise<void> {
    for (;;) {
      if (this.waitingTurn(hostId) === undefined) return;
      const host = await this.hostEntry(tenantId, hostId);
      const waiting = this.waitingTurn(hostId);
      if (waiting === undefined) return;
      const turn = this.turnRow(waiting.turn_id);
      const session = turn === null ? null : this.sessionRow(turn.session_id);
      if (turn === null || session === null)
        throw new Error(`turn ${waiting.turn_id} vanished while it waited for room`);
      const [usage] = this.hostUsageWithout(tenantId, session.session_id, hostId);
      if (usage === undefined) return;
      const box = boxSizeOf(session);
      const short = shortOf(usage, host, box);
      if (short === null) {
        await this.offer(tenantId, session, turn);
        continue;
      }
      if (onShort === "Wait" || this.stoppingOn(hostId) || keepsPausedWait(host, usage, box)) return;
      const { sessions } = tenantSchema;
      durableDb(this.ctx.storage, tenantSchema)
        .update(sessions)
        .set({ state: "Stopped" })
        .where(eq(sessions.sessionId, session.session_id))
        .run();
    }
  }

  private resumed(turn: Pick<TurnRow, "session_id" | "turn_id">): boolean {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const current = alias(turns, "current_turn");
    const currentOrder = db
      .select({ createdAt: current.createdAt, row: rowId(current) })
      .from(current)
      .where(eq(current.turnId, turn.turn_id));
    return (
      db
        .select({ turnId: turns.turnId })
        .from(turns)
        .where(
          and(eq(turns.sessionId, turn.session_id), query`(${turns.createdAt}, ${rowId(turns)}) < ${currentOrder}`),
        )
        .limit(1)
        .get() !== undefined
    );
  }

  protected resendCaller(
    turnId: string,
    sessionId: string,
    principalId: string,
    storedCaller: string | null,
  ): TenantInput<"sendTurn">["caller"] {
    if (storedCaller !== null) return RequestCallerSchema.parse(JSON.parse(storedCaller));
    const origins = tenantSchema.sessionOrigins;
    const origin = durableDb(this.ctx.storage, {})
      .select({ sessionId: origins.originSessionId, turnId: origins.originTurnId })
      .from(origins)
      .where(eq(origins.sessionId, sessionId))
      .get();
    if (origin !== undefined && !this.resumed({ session_id: sessionId, turn_id: turnId })) {
      return { kind: "Turn", ...origin };
    }
    return { kind: "Person", principalId };
  }

  protected stoppingOn(hostId: string): boolean {
    const { sessions } = tenantSchema;
    return (
      durableDb(this.ctx.storage, tenantSchema)
        .select({ sessionId: sessions.sessionId })
        .from(sessions)
        .where(and(eq(sessions.hostId, hostId), eq(sessions.state, "Stopping")))
        .get() !== undefined
    );
  }

  private async sendSettled(tenantId: string, turnId: string, hostId: string, sent: OfferSent): Promise<void> {
    if (sent === "Sent") return;
    const host = (await hostOf(this.env.DB, tenantId, hostId))?.name ?? hostId;
    const turn = this.turnRow(turnId);
    if (turn === null || !IN_FLIGHT.includes(turn.state)) return;
    const [reason, detail] = undelivered(host, sent);
    await this.failTurn(tenantId, turnId, reason, detail, iso(Date.now()));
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
    prompt: OfferedPrompt = this.fold(session.harness, turn, false),
  ): Promise<StoredTurnOffer | null> {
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

  private moveModel(sessionId: string, model: string): void {
    const { sessions, turnModels } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    db.insert(turnModels)
      .select(
        db
          .select({ turnId: turns.turnId, model: sessions.model, modelSource: sessions.modelSource })
          .from(turns)
          .innerJoin(sessions, eq(sessions.sessionId, turns.sessionId))
          .where(
            and(
              eq(turns.sessionId, sessionId),
              inArray(turns.state, IN_FLIGHT),
              or(ne(sessions.model, model), ne(sessions.modelSource, "Call")),
            ),
          ),
      )
      .onConflictDoNothing()
      .run();
    db.update(sessions).set({ model, modelSource: "Call" }).where(eq(sessions.sessionId, sessionId)).run();
  }

  protected newTurn(
    session: Pick<SessionRow, "session_id" | "principal_id" | "model" | "model_source">,
    hostId: string,
    boxId: string,
    send: TurnSend,
    now: number,
    caller?: TenantInput<"sendTurn">["caller"],
    turnId: string = newId(),
  ): TurnRow {
    const notice = downConnectorNotice(sessionConnectorUses(this.ctx.storage, session.session_id));
    const prompt = notice === null ? send.prompt : `${send.prompt}\n\n${notice}`;
    const turn: TurnRow = {
      turn_id: turnId,
      session_id: session.session_id,
      host_id: hostId,
      box_id: boxId,
      prompt,
      goal: send.goal ?? null,
      model: send.model ?? session.model,
      model_source: send.model === undefined ? session.model_source : "Call",
      warning: notice,
      state: "Offered",
      offer_sent: 0,
      line_count: 0,
      created_at: now,
      updated_at: now,
      reason: null,
      detail: null,
      failed_at: null,
    };

    const db = durableDb(this.ctx.storage, tenantSchema);
    if (send.model !== undefined) this.moveModel(turn.session_id, send.model);
    db.insert(turns)
      .values({
        turnId: turn.turn_id,
        sessionId: turn.session_id,
        hostId: turn.host_id,
        boxId: turn.box_id,
        prompt: turn.prompt,
        state: turn.state,
        lineCount: turn.line_count,
        createdAt: turn.created_at,
        updatedAt: turn.updated_at,
      })
      .run();
    if (notice !== null) {
      db.insert(tenantSchema.turnWarnings).values({ turnId: turn.turn_id, warning: notice, createdAt: now }).run();
    }
    if (turn.goal !== null) {
      db.insert(tenantSchema.turnGoals).values({ turnId: turn.turn_id, goal: turn.goal, createdAt: now }).run();
    }
    if (caller !== undefined && (caller.kind === "Turn" || caller.principalId !== session.principal_id)) {
      db.insert(tenantSchema.turnCallers)
        .values({ turnId: turn.turn_id, caller: JSON.stringify(caller) })
        .run();
    }
    cancelResend(this.ctx.storage, session.session_id);
    db.delete(tenantSchema.personStops).where(eq(tenantSchema.personStops.sessionId, session.session_id)).run();
    return turn;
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
        present: hostReports.present,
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

  private unheldTurns(hostId: string, heldTurnIds: string[]): UnheldTurnRow[] {
    const { turns } = tenantSchema;
    const earlier = alias(turns, "earlier");
    const db = durableDb(this.ctx.storage, tenantSchema);
    const warm = exists(
      db
        .select({ turnId: earlier.turnId })
        .from(earlier)
        .where(
          and(
            eq(earlier.sessionId, turns.sessionId),
            eq(earlier.boxId, turns.boxId),
            query`(${earlier.createdAt}, ${rowId(earlier)}) < (${turns.createdAt}, ${rowId(turns)})`,
          ),
        ),
    );
    return db
      .select({
        turn_id: turns.turnId,
        session_id: turns.sessionId,
        host_id: turns.hostId,
        box_id: turns.boxId,
        state: turns.state,
        offer_sent: turns.offerSent,
        unheld_heartbeats: turns.unheldHeartbeats,
        warm: query<number>`${warm}`,
      })
      .from(turns)
      .where(
        and(
          eq(turns.hostId, hostId),
          query`${turns.state} IN ('Offered', 'Running')`,
          not(inJsonList(turns.turnId, heldTurnIds)),
          notInArray(turns.turnId, db.select({ turnId: snapshotRequests.turnId }).from(snapshotRequests)),
        ),
      )
      .all();
  }

  private unheldRunningTurns(hostId: string, heldTurnIds: string[]): string[] {
    return this.unheldTurns(hostId, heldTurnIds)
      .filter((turn) => turn.state === "Running")
      .map((turn) => turn.turn_id);
  }

  private judgeHeldTurns(
    hostId: string,
    heldTurnIds: string[],
    heldSessionIds: string[],
  ): { dropped: string[]; waiting: number[] } {
    const db = durableDb(this.ctx.storage, tenantSchema);
    db.update(turns)
      .set({ unheldHeartbeats: 0 })
      .where(
        and(
          inJsonList(turns.turnId, heldTurnIds),
          eq(turns.hostId, hostId),
          inArray(turns.state, IN_FLIGHT),
          eq(turns.unheldHeartbeats, 1),
        ),
      )
      .run();
    const dropped: string[] = [];
    const waiting: number[] = [];
    for (const turn of this.unheldTurns(hostId, heldTurnIds)) {
      if (turn.state === "Running") dropped.push(turn.turn_id);
      else if (turn.unheld_heartbeats === 1) {
        const previous = turn.warm === 1 && heldSessionIds.includes(turn.session_id) ? "Idle" : "Stopped";
        const requeued = this.requeue(turn.turn_id, turn, previous) && previous === "Stopped";
        const session = requeued ? this.sessionRow(turn.session_id) : null;
        if (session !== null) waiting.push(session.box_disk_mib);
      } else if (turn.offer_sent === 1)
        db.update(turns).set({ unheldHeartbeats: 1 }).where(eq(turns.turnId, turn.turn_id)).run();
    }
    return { dropped, waiting };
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
    const welcoming = report.channelProtocol >= HOLDS_CHANNEL_PROTOCOL;
    this.refusedTurns.delete(hostId);
    const { dropped, holds } = this.ctx.storage.transactionSync(() => {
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
    if (holds !== null) await this.host(hostId).welcome(holds, await this.welcomeOrders(hostId, holds));

    const { sessions } = tenantSchema;
    const sent = durableDb(this.ctx.storage, tenantSchema)
      .select({ turn_id: turns.turnId })
      .from(turns)
      .innerJoin(sessions, eq(sessions.sessionId, turns.sessionId))
      .where(
        and(
          eq(turns.hostId, hostId),
          eq(turns.state, "Offered"),
          eq(turns.offerSent, 1),
          eq(sessions.harness, "Antigravity"),
        ),
      )
      .all();
    if (sent.length > 0 && !(await this.antigravityHost(hostId))) {
      const detail = `host ${hostId} cannot run Antigravity on its current connection; update the supervisor and send the turn again`;
      for (const { turn_id } of sent) {
        const turn = this.turnRow(turn_id);
        if (turn?.state === "Offered" && turn.host_id === hostId && turn.offer_sent === 1)
          await this.failTurn(tenantId, turn_id, "HostUpdating", detail, iso(report.now));
      }
    }
    const unnamed = this.selectTurns()
      .where(and(eq(turns.hostId, hostId), eq(turns.state, "Offered"), eq(turns.offerSent, 1)))
      .all()
      .filter((turn) => turn.model_source === "Harness" && !heldTurnIds.includes(turn.turn_id));
    if (unnamed.length > 0 && !(await this.unnamedModelHost(hostId))) {
      for (const turn of unnamed) this.requeue(turn.turn_id, turn, this.boxUnborn(turn) ? "Stopped" : "Idle");
    }
    await this.dropTurns(tenantId, hostId, dropped, report.now);
    await this.offerHeld(tenantId, null);
  }

  private boxlessRunningTurns(turnIds: string[], heldSessionIds: string[]): Set<string> {
    const rows = durableDb(this.ctx.storage, tenantSchema)
      .select({ turn_id: turns.turnId })
      .from(turns)
      .where(
        and(
          inJsonList(turns.turnId, turnIds),
          eq(turns.state, "Running"),
          not(inJsonList(turns.sessionId, heldSessionIds)),
        ),
      )
      .all();
    return new Set(rows.map((row) => row.turn_id));
  }

  private holdsOn(hostId: string): BoxHold[] {
    const budgetMs = settingsOf(this.env).turnTotalBudgetSeconds * 1000;
    const { sessions } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const held = alias(turns, "held");
    const latest = db
      .select({ turnId: held.turnId })
      .from(held)
      .where(
        and(
          eq(held.sessionId, sessions.sessionId),
          eq(held.boxId, sessions.boxId),
          or(
            eq(held.state, "Running"),
            inArray(held.turnId, db.select({ turnId: turnCancels.turnId }).from(turnCancels)),
          ),
        ),
      )
      .orderBy(desc(held.createdAt), desc(held.turnId))
      .limit(1);
    const rows = db
      .select({
        sessionId: sessions.sessionId,
        boxId: sessions.boxId,
        personaId: sessions.personaId,
        turnId: turns.turnId,
        cancelPending: isNotNull(turnCancels.turnId).mapWith(Boolean),
        budgetStart: turnBudgetStart(db),
      })
      .from(sessions)
      .leftJoin(turns, eq(turns.turnId, latest))
      .leftJoin(turnCancels, eq(turnCancels.turnId, turns.turnId))
      .where(and(eq(sessions.hostId, hostId), inArray(sessions.state, ["Starting", "Running", "Idle", "Stopping"])))
      .orderBy(asc(sessions.sessionId))
      .all();

    return rows.map((row) => {
      const latest = this.lastRanTurn(row.sessionId);
      const hold: BoxHold = {
        sessionId: row.sessionId,
        boxId: row.boxId,
        boxRetention: "Warm",
        idleSeconds: this.resolvedLifecycle(row.personaId).idleSeconds,
        snapshotCurrent: latest === null || this.snapshotHeld(row.sessionId, latest.turn_id),
      };
      if (row.turnId === null) return hold;
      const deadline = iso(row.budgetStart + budgetMs);
      return { ...hold, turn: { turnId: row.turnId, deadline, cancelPending: row.cancelPending } };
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
    const { pendingDiscards } = tenantSchema;
    const discards = durableDb(this.ctx.storage, tenantSchema)
      .select({ sessionId: pendingDiscards.sessionId, boxId: pendingDiscards.boxId })
      .from(pendingDiscards)
      .where(eq(pendingDiscards.hostId, hostId))
      .all();
    const orders: (BoxOrder | Promise<BoxOrder>)[] = discards.map((discard) => ({ type: "BoxDiscard", ...discard }));
    for (const { sessionId, boxId } of holds) {
      const requests = this.boxSnapshotRequests(sessionId, boxId);
      for (const request of requests) orders.push(this.snapshotOrder(request, request.createdAt));

      const cancels = durableDb(this.ctx.storage, tenantSchema)
        .select({ turnId: turns.turnId })
        .from(turnCancels)
        .innerJoin(turns, eq(turns.turnId, turnCancels.turnId))
        .where(and(eq(turns.sessionId, sessionId), eq(turns.boxId, boxId), eq(turns.hostId, hostId)))
        .orderBy(asc(turns.createdAt), asc(turns.turnId))
        .all();
      for (const { turnId } of cancels) orders.push({ type: "TurnCancel", turnId });

      if (this.sessionRow(sessionId)?.state !== "Stopping") continue;
      const latest = this.lastRanTurn(sessionId);
      if (latest !== null) {
        const order = this.snapshotOrTeardown(sessionId, boxId, latest.turn_id);
        if (order !== null && order !== "Snapshot") orders.push(order);
      }
    }
    return Promise.all(orders);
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
    const { queuedStarts, sessionBoxDisk, sessions } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const allowances = db
      .select({
        allowanceMib:
          query<number>`min(coalesce(${sessionBoxDisk.boxDiskMib}, ${sessions.boxDiskMib}), ${DISK_ALLOWANCE_MIB})`.as(
            "allowance_mib",
          ),
      })
      .from(turns)
      .innerJoin(sessions, eq(sessions.sessionId, turns.sessionId))
      .leftJoin(sessionBoxDisk, eq(sessionBoxDisk.sessionId, sessions.sessionId))
      .where(and(eq(turns.state, "Offered"), eq(turns.offerSent, 0), eq(sessions.state, "Stopped")))
      .unionAll(
        db
          .select({
            allowanceMib: query<number>`min(${queuedStarts.boxDiskMib}, ${DISK_ALLOWANCE_MIB})`,
          })
          .from(queuedStarts)
          .where(isNull(queuedStarts.failedAt)),
      )
      .as("waiting_allowances");
    const waits = db.select({ one: query<number>`1` }).from(allowances).limit(1).get();
    if (waits === undefined) return undefined;
    const [usage] = this.hostUsageWithout(tenantId, null, hostId);
    if (usage === undefined) return undefined;
    const headroom = diskHeadroomMib(usage);
    if (headroom === undefined) return undefined;
    const waiting = db
      .select({ allowanceMib: query<number | null>`min(${allowances.allowanceMib})` })
      .from(allowances)
      .where(gt(allowances.allowanceMib, headroom))
      .get();
    if (waiting === undefined) throw new Error("waiting disk allowance query returned no result");
    if (waiting.allowanceMib === null) return undefined;
    return diskWakeMib(usage, waiting.allowanceMib);
  }

  private async wakeDiskShort(tenantId: string, boxDiskMib: number[]): Promise<void> {
    if (boxDiskMib.length === 0) return;
    const short = this.listHostUsage(tenantId).filter((usage) =>
      boxDiskMib.some((box) => diskWakeMib(usage, box) !== undefined),
    );
    await Promise.all(short.map((usage) => this.host(usage.hostId).raiseWake()));
  }

  protected async hostHeartbeat(
    tenantId: string,
    hostId: string,
    report: HostReport,
    reportedHealth: HostReportedHealth,
    held: {
      reportedHealthDetail?: string;
      heldTurnIds: string[];
      heldSessionIds: string[];
      heldClaudeSetupIds: string[];
    },
  ): Promise<void> {
    const { heldTurnIds, heldSessionIds } = held;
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
      heardAt: now,
      present: 1,
      suspendedDiskMib: usage.suspendedDiskMib ?? 0,
    };
    const { dropped, lost, waiting } = this.ctx.storage.transactionSync(() => {
      const before = this.hostHeadroom(hostId);
      const updated = durableDb(this.ctx.storage, tenantSchema)
        .update(hostReports)
        .set(values)
        .where(
          and(
            eq(hostReports.hostId, hostId),
            or(
              eq(hostReports.present, 0),
              ne(hostReports.memoryBudgetMib, values.memoryBudgetMib),
              ne(hostReports.memoryHeldMib, values.memoryHeldMib),
              ne(hostReports.memoryAvailableMib, values.memoryAvailableMib),
              ne(hostReports.diskBudgetMib, values.diskBudgetMib),
              ne(hostReports.diskHeldMib, values.diskHeldMib),
              ne(hostReports.loadAverage, values.loadAverage),
              ne(hostReports.reportedHealth, reportedHealth),
              ne(hostReports.suspendedDiskMib, values.suspendedDiskMib),
            ),
          ),
        )
        .returning({ hostId: hostReports.hostId })
        .get();
      const diskWritten =
        before?.channel_protocol === report.channelProtocol ? this.reportDiskFree(hostId, report.diskFree) : 0;
      if (before !== undefined && (updated !== undefined || diskWritten > 0)) this.headroomChanged(hostId, before);
      if (before !== undefined) this.reportHealthDetail(hostId, held.reportedHealthDetail);
      if (before !== undefined) this.recordHeldBoxes(hostId, [...heldSessionIds, ...held.heldClaudeSetupIds]);
      const judged = this.judgeHeldTurns(hostId, [...heldTurnIds, ...this.dispatchingOffers], heldSessionIds);
      const boxless = this.welcomeBeat(hostId)
        ? this.boxlessRunningTurns(judged.dropped, heldSessionIds)
        : new Set<string>();
      return {
        dropped: judged.dropped.filter((turnId) => !boxless.has(turnId)),
        lost: [...boxless],
        waiting: judged.waiting,
      };
    });
    await this.wakeDiskShort(tenantId, waiting);
    await this.loseBoxes(tenantId, hostId, lost, report.now);
    await this.dropTurns(tenantId, hostId, dropped, report.now);
    await this.reconcileHeldSessions(tenantId, hostId, heldSessionIds, report.now);
    await this.relievePressure(tenantId, hostId, report.now);
    await this.offerHeld(tenantId, null);
  }

  private reportHealthDetail(hostId: string, detail: string | undefined): void {
    const { hostHealthDetails } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    if (detail === undefined) {
      db.delete(hostHealthDetails).where(eq(hostHealthDetails.hostId, hostId)).run();
      return;
    }
    db.insert(hostHealthDetails)
      .values({ hostId, detail })
      .onConflictDoUpdate({
        target: hostHealthDetails.hostId,
        set: { detail },
        setWhere: ne(hostHealthDetails.detail, detail),
      })
      .run();
  }

  private recordHeldBoxes(hostId: string, holderIds: string[]): void {
    const { hostHeldBoxes } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const freed = db
      .delete(hostHeldBoxes)
      .where(and(eq(hostHeldBoxes.hostId, hostId), not(inJsonList(hostHeldBoxes.holderId, holderIds))))
      .returning({ holderId: hostHeldBoxes.holderId })
      .all();
    if (freed.length > 0) this.releaseRoom(hostId, "PoolExhausted");
    db.insert(hostHeldBoxes)
      .select(
        db
          .select({ hostId: boundValue("host_id", hostId), holderId: query<string>`value`.as("holder_id") })
          .from(query`json_each(${JSON.stringify(holderIds)})`)
          .where(query`true`),
      )
      .onConflictDoNothing()
      .run();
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
    await this.releaseUnneededBoxes(hostId, heldSessionIds);
    const { sessions, suspendedDisks } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const gone = db
      .update(sessions)
      .set({ state: "Stopped", updatedAt: now })
      .where(
        and(
          eq(sessions.hostId, hostId),
          inArray(sessions.state, ["Idle", "Stopping"]),
          not(inJsonList(sessions.sessionId, heldSessionIds)),
          notExists(
            db
              .select({ sessionId: suspendedDisks.sessionId })
              .from(suspendedDisks)
              .where(eq(suspendedDisks.sessionId, sessions.sessionId)),
          ),
          or(
            eq(sessions.state, "Idle"),
            notExists(
              db
                .select({ snapshotId: snapshotRequests.snapshotId })
                .from(snapshotRequests)
                .where(eq(snapshotRequests.sessionId, sessions.sessionId)),
            ),
          ),
        ),
      )
      .returning({ sessionId: sessions.sessionId })
      .all();
    for (const { sessionId } of gone) this.sessionEntered(sessionId, "Stopped", now);
    const requests = db
      .select(getTableColumns(snapshotRequests))
      .from(snapshotRequests)
      .crossJoin(sessions)
      .where(
        and(
          eq(sessions.sessionId, snapshotRequests.sessionId),
          eq(sessions.hostId, hostId),
          not(inJsonList(snapshotRequests.sessionId, heldSessionIds)),
        ),
      )
      .all();
    if (requests.length > 0) {
      const host = await this.hostName(tenantId, hostId);
      const detail = `host ${host} reported the boxes it holds and the box of this snapshot was not among them, so the snapshot is gone`;
      await this.snapshotsGone(tenantId, requests, detail, "Idle", now);
    }
    await this.offerRoomed(tenantId, hostId, "Release");
    await this.offerRoomedSetup(tenantId, hostId, "Fail");
  }

  private async releaseUnneededBoxes(hostId: string, heldSessionIds: string[]): Promise<void> {
    const unneeded = durableDb(this.ctx.storage, tenantSchema)
      .selectDistinct({ sessionId: sessions.sessionId, boxId: sessions.boxId })
      .from(query`json_each(${JSON.stringify(heldSessionIds)}) as held`)
      .crossJoin(sessions)
      .where(
        and(
          eq(sessions.sessionId, query`held.value`),
          eq(sessions.hostId, hostId),
          inArray(sessions.state, ["Stopped", "Archived"]),
        ),
      )
      .all();
    for (const { sessionId, boxId } of unneeded) {
      await this.host(hostId).send({ type: "BoxDiscard", sessionId, boxId });
    }
  }

  protected hostGone(hostId: string, heardAt: number): void {
    this.drainsTouched.add(hostId);
    const { hostReports } = tenantSchema;
    durableDb(this.ctx.storage, tenantSchema)
      .update(hostReports)
      .set({ present: 0, heardAt: query`MAX(${hostReports.heardAt}, ${heardAt})` })
      .where(and(eq(hostReports.hostId, hostId), eq(hostReports.present, 1)))
      .run();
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
    await this.armAlarm();
    if (!gone) await this.moveDrained(tenantId, hostId, now);
    if (gone || this.drainDue(hostId, now)) return this.finishRevoke(tenantId, hostId, now);
  }

  private touchDrain(sessionId: string): void {
    const { sessions, hostDrains } = tenantSchema;
    const row = durableDb(this.ctx.storage, tenantSchema)
      .select({ hostId: hostDrains.hostId })
      .from(sessions)
      .innerJoin(hostDrains, eq(hostDrains.hostId, sessions.hostId))
      .where(eq(sessions.sessionId, sessionId))
      .get();
    if (row !== undefined) this.drainsTouched.add(row.hostId);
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
      due = true;
    }
    for (const hostId of touched) this.drainsTouched.delete(hostId);
    if (due) await this.armAlarm();
  }

  protected async revokeDue(tenantId: string, now: number): Promise<void> {
    const { hostDrains } = tenantSchema;
    const due = durableDb(this.ctx.storage, tenantSchema)
      .select({ hostId: hostDrains.hostId })
      .from(hostDrains)
      .where(lte(hostDrains.revokeAt, now))
      .all();
    for (const { hostId } of due) await this.finishRevoke(tenantId, hostId, now);
  }

  private pendingSnapshot(sessionId: Column): SQL {
    return exists(
      durableDb(this.ctx.storage, tenantSchema)
        .select({ snapshotId: snapshotRequests.snapshotId })
        .from(snapshotRequests)
        .where(eq(snapshotRequests.sessionId, sessionId)),
    );
  }

  private sessionHasTurn(sessionId: Column, predicate: SQL | undefined): SQL {
    const { turns } = tenantSchema;
    return exists(
      durableDb(this.ctx.storage, tenantSchema)
        .select({ turnId: turns.turnId })
        .from(turns)
        .where(and(eq(turns.sessionId, sessionId), predicate)),
    );
  }

  private drainDue(hostId: string, now: number): boolean {
    const { hostDrains, hostReports, sessions, turns } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    return (
      db
        .select({ hostId: hostDrains.hostId })
        .from(hostDrains)
        .where(
          and(
            eq(hostDrains.hostId, hostId),
            or(
              lte(hostDrains.revokeAt, now),
              notExists(
                db
                  .select({ hostId: hostReports.hostId })
                  .from(hostReports)
                  .where(and(eq(hostReports.hostId, hostId), eq(hostReports.present, 1))),
              ),
              notExists(
                db
                  .select({ sessionId: sessions.sessionId })
                  .from(sessions)
                  .where(
                    and(
                      eq(sessions.hostId, hostId),
                      inArray(sessions.state, ON_HOST),
                      or(
                        eq(sessions.state, "Stopping"),
                        this.pendingSnapshot(sessions.sessionId),
                        this.sessionHasTurn(sessions.sessionId, eq(turns.state, "Running")),
                      ),
                    ),
                  ),
              ),
            ),
          ),
        )
        .get() !== undefined
    );
  }

  private async moveDrained(tenantId: string, hostId: string, now: number): Promise<void> {
    const { hostReports, sessions, suspendedDisks } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const present = db
      .select({ hostId: hostReports.hostId })
      .from(hostReports)
      .where(and(eq(hostReports.hostId, hostId), eq(hostReports.present, 1)))
      .get();
    if (present === undefined) return;
    const { idle, suspended } = this.ctx.storage.transactionSync(() => {
      const drained = and(
        eq(sessions.hostId, hostId),
        not(this.pendingSnapshot(sessions.sessionId)),
        not(this.sessionHasTurn(sessions.sessionId, dispatchedTurn())),
      );
      const suspended = db
        .update(sessions)
        .set({ state: "Stopped", updatedAt: now })
        .where(and(drained, eq(sessions.state, "Suspended")))
        .returning({ sessionId: sessions.sessionId })
        .all()
        .map(({ sessionId }) => sessionId);
      db.delete(suspendedDisks).where(inJsonList(suspendedDisks.sessionId, suspended)).run();
      const idle = db
        .select({ session_id: sessions.sessionId, host_id: sessions.hostId, box_id: sessions.boxId })
        .from(sessions)
        .where(and(drained, eq(sessions.state, "Idle")))
        .all();
      for (const session of idle) this.setSessionState(session.session_id, "Stopping", now);
      return { idle, suspended };
    });
    for (const sessionId of suspended) this.sessionEntered(sessionId, "Stopped", now);
    for (const session of idle) await this.stopBox(tenantId, session);
    if (suspended.length > 0) await this.offerHeld(tenantId, suspended);
  }

  private recordSessionFailure(sessionId: string, reason: TurnFailureReason, detail: string): void {
    durableDb(this.ctx.storage, tenantSchema)
      .insert(tenantSchema.sessionFailures)
      .values({ sessionId, reason, detail })
      .onConflictDoNothing()
      .run();
  }

  private sessionFailure(sessionId: string): { reason: TurnFailureReason; detail: string } {
    const { sessionFailures, queuedStarts } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const failure = db
      .select({ reason: query<TurnFailureReason>`${sessionFailures.reason}`, detail: sessionFailures.detail })
      .from(sessionFailures)
      .where(eq(sessionFailures.sessionId, sessionId))
      .unionAll(
        db
          .select({
            reason: query<TurnFailureReason>`${queuedStarts.failureReason}`,
            detail: query<string>`${queuedStarts.failureDetail}`,
          })
          .from(queuedStarts)
          .where(and(eq(queuedStarts.sessionId, sessionId), isNotNull(queuedStarts.failedAt))),
      )
      .limit(1)
      .get();
    if (failure === undefined) throw new Error(`session ${sessionId} reads Failed with no recorded failure`);
    return failure;
  }

  private async finishRevoke(tenantId: string, hostId: string, now: number): Promise<void> {
    const { hostDrains } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const drain = db.select().from(hostDrains).where(eq(hostDrains.hostId, hostId)).get();
    if (drain === undefined) return;
    await this.host(hostId).revoke("the tenant revoked this host");
    const host = drain.hostName;
    const turnDetail = `host ${host} was revoked before this turn finished, so the session failed; start a new session to go on`;
    const sessionDetail = `host ${host} was revoked before the session moved off it with its work stored in a snapshot; start a new session to go on`;
    const heldDetail = `host ${host} was revoked before the session moved off it, so the session failed and this turn never ran; start a new session to go on`;
    const snapshotDetail = `host ${host} was revoked before it answered the snapshot`;
    const { hostReports } = tenantSchema;
    const { inFlight, ended, waiting } = this.ctx.storage.transactionSync(() => {
      db.delete(hostReports).where(eq(hostReports.hostId, hostId)).run();
      forgetSupervisorUpdates(this.ctx.storage, hostId);

      const { sessions, sessionBoxDisk } = tenantSchema;
      const waiting = db
        .select({ boxDiskMib: query<number>`coalesce(${sessionBoxDisk.boxDiskMib}, ${sessions.boxDiskMib})` })
        .from(turns)
        .innerJoin(sessions, eq(sessions.sessionId, turns.sessionId))
        .leftJoin(sessionBoxDisk, eq(sessionBoxDisk.sessionId, sessions.sessionId))
        .where(and(eq(sessions.hostId, hostId), eq(turns.state, "Offered"), eq(turns.offerSent, 1)))
        .all()
        .map((row) => row.boxDiskMib);
      db.update(turns)
        .set({ offerSent: 0, unheldHeartbeats: 0, updatedAt: now })
        .where(
          and(
            eq(turns.state, "Offered"),
            eq(turns.offerSent, 1),
            inArray(
              turns.sessionId,
              db.select({ sessionId: sessions.sessionId }).from(sessions).where(eq(sessions.hostId, hostId)),
            ),
          ),
        )
        .run();
      const storedTurn = alias(turns, "stored_turn");
      const unstored = this.sessionHasTurn(
        sessions.sessionId,
        and(
          ne(turns.state, "Offered"),
          notInArray(turns.turnId, db.select({ turnId: turnFolds.turnId }).from(turnFolds)),
          notExists(
            db
              .select({ snapshotId: snapshotTable.snapshotId })
              .from(snapshotTable)
              .innerJoin(storedTurn, eq(storedTurn.turnId, snapshotTable.turnId))
              .where(
                and(
                  eq(snapshotTable.sessionId, turns.sessionId),
                  query`(${storedTurn.createdAt}, ${rowId(storedTurn)}) >= (${turns.createdAt}, ${rowId(turns)})`,
                ),
              ),
          ),
        ),
      );
      const state = query<"Stopped" | "Failed">`CASE
        WHEN ${this.pendingSnapshot(sessions.sessionId)} OR ${unstored} THEN 'Failed' ELSE ${drain.settlesAs} END`;
      const ended = db
        .update(sessions)
        .set({ updatedAt: now, state })
        .where(
          and(
            eq(sessions.hostId, hostId),
            inArray(sessions.state, ON_HOST),
            not(this.sessionHasTurn(sessions.sessionId, dispatchedTurn())),
          ),
        )
        .returning({ session_id: sessions.sessionId, state: query<"Stopped" | "Failed">`${sessions.state}` })
        .all();
      const requests = db
        .select(getTableColumns(snapshotRequests))
        .from(snapshotRequests)
        .innerJoin(sessions, eq(sessions.sessionId, snapshotRequests.sessionId))
        .where(eq(sessions.hostId, hostId))
        .all();
      for (const request of requests) this.writeSnapshotFailure(request, "NotAnswered", snapshotDetail, iso(now));

      const inFlight = db
        .select({ turn_id: turns.turnId })
        .from(turns)
        .innerJoin(sessions, eq(sessions.sessionId, turns.sessionId))
        .where(and(eq(sessions.hostId, hostId), dispatchedTurn()))
        .orderBy(asc(turns.createdAt), asc(rowId(turns)))
        .all();
      for (const { session_id, state } of ended) {
        if (state !== "Failed") continue;
        this.recordSessionFailure(session_id, "HostRevoked", sessionDetail);
        for (const { turn_id } of this.inFlightTurns(session_id))
          this.cancelWaiting(session_id, turn_id, "HostRevoked", heldDetail, now);
      }
      db.delete(tenantSchema.suspendedDisks)
        .where(
          inArray(
            tenantSchema.suspendedDisks.sessionId,
            db
              .select({ sessionId: tenantSchema.sessions.sessionId })
              .from(tenantSchema.sessions)
              .where(eq(tenantSchema.sessions.hostId, hostId)),
          ),
        )
        .run();
      return { inFlight, ended, waiting };
    });
    await this.wakeDiskShort(tenantId, waiting);
    for (const { session_id, state } of ended) this.sessionEntered(session_id, state, now);
    for (const { turn_id } of inFlight) {
      const unanswered = db
        .select({ detail: snapshotFailures.detail })
        .from(snapshotFailures)
        .where(and(eq(snapshotFailures.turnId, turn_id), eq(snapshotFailures.reason, "NotAnswered")))
        .limit(1)
        .get();
      if (unanswered === undefined)
        await this.failTurn(tenantId, turn_id, "HostRevoked", turnDetail, iso(now), "Failed");
      else
        await this.failTurn(
          tenantId,
          turn_id,
          "SnapshotNotStored",
          `${unanswered.detail}, so the session failed; start a new session to go on`,
          iso(now),
          "Failed",
        );
    }
    db.delete(hostDrains).where(eq(hostDrains.hostId, hostId)).run();
    await this.offerHeld(tenantId, null);
  }

  protected runningTurnsByHost(): RunningTurns[] {
    const { sessions } = tenantSchema;
    return durableDb(this.ctx.storage, tenantSchema)
      .select({ hostId: turns.hostId, runningTurns: countDistinct(turns.sessionId) })
      .from(turns)
      .innerJoin(sessions, eq(sessions.sessionId, turns.sessionId))
      .where(and(inArray(turns.state, IN_FLIGHT), ne(sessions.state, "Stopped")))
      .groupBy(turns.hostId)
      .all();
  }

  protected heldBoxes(sessionId: string | null = null): HeldBox[] {
    return this.selectHeldBoxes(sessionId, null);
  }

  private oldestIdleBox(hostId: string): HeldBox | undefined {
    const [oldest] = this.selectHeldBoxes(null, hostId);
    return oldest;
  }

  private selectHeldBoxes(sessionId: string | null, idleOn: string | null): HeldBox[] {
    const { sessions, sessionBoxMemory, sessionBoxDisk, suspendedDisks, turns } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const latestEnd = db
      .select({ updatedAt: max(turns.updatedAt) })
      .from(turns)
      .where(eq(turns.sessionId, sessions.sessionId));
    const evictable = and(
      eq(sessions.state, "Idle"),
      not(this.sessionHasTurn(sessions.sessionId, inArray(turns.state, IN_FLIGHT))),
      notExists(this.unresolvedStopFailure()),
      notExists(this.unresolvedSnapshotFailure()),
    );
    const lastTurnEndedAt = query<number>`coalesce((${latestEnd}), ${sessions.updatedAt})`;
    const rows = db
      .select({
        sessionId: sessions.sessionId,
        hostId: sessions.hostId,
        boxMemoryMib: query<number>`coalesce(${sessionBoxMemory.boxMemoryMib}, ${sessions.boxMemoryMib})`,
        boxDiskMib: query<number>`coalesce(${sessionBoxDisk.boxDiskMib}, ${sessions.boxDiskMib})`,
        retainedDiskBytes: suspendedDisks.diskBytes,
        evictable: query<number>`${evictable}`,
        stopping: query<number>`${eq(sessions.state, "Stopping")}`,
        lastTurnEndedAt,
      })
      .from(sessions)
      .leftJoin(sessionBoxMemory, eq(sessionBoxMemory.sessionId, sessions.sessionId))
      .leftJoin(sessionBoxDisk, eq(sessionBoxDisk.sessionId, sessions.sessionId))
      .leftJoin(
        suspendedDisks,
        and(eq(suspendedDisks.sessionId, sessions.sessionId), eq(suspendedDisks.boxId, sessions.boxId)),
      )
      .where(
        and(
          inArray(sessions.state, ["Idle", "Stopping"]),
          sessionId === null ? this.onReportedHost(sessions.hostId) : eq(sessions.sessionId, sessionId),
          idleOn === null ? undefined : and(eq(sessions.hostId, idleOn), evictable),
        ),
      )
      .orderBy(asc(lastTurnEndedAt), asc(sessions.sessionId));
    const held = idleOn === null ? rows.all() : rows.limit(1).all();
    return held.map(({ retainedDiskBytes, ...row }) => ({
      ...row,
      boxMemoryMib: retainedDiskBytes === null ? row.boxMemoryMib : 0,
      boxDiskMib: retainedDiskBytes === null ? row.boxDiskMib : Math.ceil(retainedDiskBytes / MIB),
      evictable: row.evictable === 1,
      stopping: row.stopping === 1,
      retained: retainedDiskBytes !== null,
    }));
  }

  private onReportedHost(hostId: Column): SQL {
    const { hostReports } = tenantSchema;
    const reported = durableDb(this.ctx.storage, tenantSchema).select({ hostId: hostReports.hostId }).from(hostReports);
    return inArray(hostId, reported);
  }

  private unresolvedStopFailure() {
    const { stopFailures } = tenantSchema;
    return durableDb(this.ctx.storage, tenantSchema)
      .select({ failureId: stopFailures.stopFailureId })
      .from(stopFailures)
      .where(this.unresolved(stopFailures.sessionId, stopFailures.createdAt));
  }

  private unresolvedSnapshotFailure() {
    return durableDb(this.ctx.storage, tenantSchema)
      .select({ failureId: snapshotFailures.snapshotId })
      .from(snapshotFailures)
      .where(this.unresolved(snapshotFailures.sessionId, snapshotFailures.createdAt));
  }

  private unresolved(failedSessionId: Column, failedAt: Column): SQL | undefined {
    const { sessions, turns } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const latestEnd = db
      .select({ updatedAt: max(turns.updatedAt) })
      .from(turns)
      .where(eq(turns.sessionId, sessions.sessionId));
    return and(
      eq(failedSessionId, sessions.sessionId),
      gte(failedAt, query`coalesce((${latestEnd}), 0)`),
      notExists(
        db
          .select({ snapshotId: snapshotTable.snapshotId })
          .from(snapshotTable)
          .where(and(eq(snapshotTable.sessionId, sessions.sessionId), gt(snapshotTable.updatedAt, failedAt))),
      ),
    );
  }

  protected retainedDisks(earliestOn: string | null = null): HeldBox[] {
    const { sessions, suspendedDisks } = tenantSchema;
    const rows = durableDb(this.ctx.storage, tenantSchema)
      .select({
        sessionId: sessions.sessionId,
        hostId: sessions.hostId,
        diskBytes: suspendedDisks.diskBytes,
        retainedAt: suspendedDisks.retainedAt,
      })
      .from(sessions)
      .innerJoin(
        suspendedDisks,
        and(eq(suspendedDisks.sessionId, sessions.sessionId), eq(suspendedDisks.boxId, sessions.boxId)),
      )
      .where(
        and(
          eq(sessions.state, "Suspended"),
          notExists(this.unresolvedStopFailure()),
          earliestOn === null ? this.onReportedHost(sessions.hostId) : eq(sessions.hostId, earliestOn),
        ),
      )
      .orderBy(asc(suspendedDisks.retainedAt), asc(sessions.sessionId));
    const retained = earliestOn === null ? rows.all() : rows.limit(1).all();
    return retained.map(({ sessionId, hostId: held, diskBytes, retainedAt }) => ({
      sessionId,
      hostId: held,
      boxMemoryMib: 0,
      boxDiskMib: Math.ceil(diskBytes / MIB),
      evictable: true,
      stopping: false,
      retained: true,
      lastTurnEndedAt: retainedAt,
    }));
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
    const {
      claudeSetups,
      claudeSetupWaits,
      hostDiskFree,
      hostHealthDetails,
      hostHeldBoxes,
      hostReports,
      suspendedDisks,
    } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const liveSetup = inArray(claudeSetups.state, ["Starting", "AwaitingCode", "Minting"]);
    const boxes = db
      .select({
        hostId: sessions.hostId,
        running: query<number>`${inArray(sessions.state, ["Starting", "Running"])}`.as("running"),
        warm: query<number>`${inArray(sessions.state, ["Idle", "Stopping"])}`.as("warm"),
        memoryMib: query<number>`coalesce(${sessionBoxMemory.boxMemoryMib}, ${sessions.boxMemoryMib})`.as("memory_mib"),
        diskMib: query<number>`coalesce(${sessionBoxDisk.boxDiskMib}, ${sessions.boxDiskMib})`.as("disk_mib"),
      })
      .from(sessions)
      .leftJoin(sessionBoxMemory, eq(sessionBoxMemory.sessionId, sessions.sessionId))
      .leftJoin(sessionBoxDisk, eq(sessionBoxDisk.sessionId, sessions.sessionId))
      .where(
        and(
          inArray(sessions.state, ["Starting", "Running", "Idle", "Stopping"]),
          query`${sessions.sessionId} is not ${sessionId}`,
          hostIds === null ? this.onReportedHost(sessions.hostId) : inJsonList(sessions.hostId, hostIds),
          notExists(
            db
              .select({ sessionId: suspendedDisks.sessionId })
              .from(suspendedDisks)
              .where(and(eq(suspendedDisks.sessionId, sessions.sessionId), eq(suspendedDisks.boxId, sessions.boxId))),
          ),
        ),
      )
      .unionAll(
        db
          .select({
            hostId: claudeSetups.hostId,
            running: query<number>`1`,
            warm: query<number>`0`,
            memoryMib: claudeSetups.boxMemoryMib,
            diskMib: claudeSetups.boxDiskMib,
          })
          .from(claudeSetups)
          .where(
            and(
              liveSetup,
              hostIds === null ? undefined : inJsonList(claudeSetups.hostId, hostIds),
              notExists(
                db
                  .select({ setupId: claudeSetupWaits.claudeSetupId })
                  .from(claudeSetupWaits)
                  .where(eq(claudeSetupWaits.claudeSetupId, claudeSetups.claudeSetupId)),
              ),
            ),
          ),
      )
      .unionAll(
        db
          .select({
            hostId: hostHeldBoxes.hostId,
            running: query<number>`1`,
            warm: query<number>`0`,
            memoryMib: query<number>`0`,
            diskMib: query<number>`0`,
          })
          .from(hostHeldBoxes)
          .where(
            and(
              query`${hostHeldBoxes.holderId} is not ${sessionId}`,
              hostIds === null ? undefined : inJsonList(hostHeldBoxes.hostId, hostIds),
              notExists(
                db
                  .select({ sessionId: sessions.sessionId })
                  .from(sessions)
                  .where(
                    and(
                      eq(sessions.sessionId, hostHeldBoxes.holderId),
                      eq(sessions.hostId, hostHeldBoxes.hostId),
                      inArray(sessions.state, ["Starting", "Running", "Idle", "Stopping", "Suspended"]),
                    ),
                  ),
              ),
              notExists(
                db
                  .select({ setupId: claudeSetups.claudeSetupId })
                  .from(claudeSetups)
                  .where(
                    and(
                      eq(claudeSetups.claudeSetupId, hostHeldBoxes.holderId),
                      eq(claudeSetups.hostId, hostHeldBoxes.hostId),
                      liveSetup,
                    ),
                  ),
              ),
            ),
          ),
      )
      .as("boxes");
    const totals = db
      .select({
        hostId: boxes.hostId,
        boxesRunning: query<number>`sum(${boxes.running})`.as("boxes_running"),
        boxesWarm: query<number>`sum(${boxes.warm})`.as("boxes_warm"),
        memoryMib: query<number>`sum(${boxes.memoryMib})`.as("boxes_memory_mib"),
        diskMib: query<number>`sum(${boxes.diskMib})`.as("boxes_disk_mib"),
        diskAllowanceMib: query<number>`sum(min(${boxes.diskMib}, ${DISK_ALLOWANCE_MIB}))`.as(
          "boxes_disk_allowance_mib",
        ),
      })
      .from(boxes)
      .groupBy(boxes.hostId)
      .as("box_totals");
    const boxMemory = query`coalesce(${sessionBoxMemory.boxMemoryMib}, ${sessions.boxMemoryMib})`;
    const boxDisk = query`coalesce(${sessionBoxDisk.boxDiskMib}, ${sessions.boxDiskMib})`;
    const unreported = (mib: SQL): SQL<number> =>
      query<number>`sum(case when ${suspendedDisks.retainedAt} >= ${hostReports.heardAt} then ${mib} else 0 end)`;
    const retained = db
      .select({
        hostId: hostReports.hostId,
        diskMib: query<number>`sum(cast((${suspendedDisks.diskBytes} + ${MIB} - 1) / ${MIB} as integer))`.as(
          "retained_disk_mib",
        ),
        unreportedMemoryMib: unreported(boxMemory).as("unreported_memory_mib"),
        unreportedDiskMib: unreported(boxDisk).as("unreported_disk_mib"),
      })
      .from(hostReports)
      .crossJoin(sessions)
      .innerJoin(
        suspendedDisks,
        and(eq(suspendedDisks.sessionId, sessions.sessionId), eq(suspendedDisks.boxId, sessions.boxId)),
      )
      .leftJoin(sessionBoxMemory, eq(sessionBoxMemory.sessionId, sessions.sessionId))
      .leftJoin(sessionBoxDisk, eq(sessionBoxDisk.sessionId, sessions.sessionId))
      .where(
        and(
          eq(sessions.hostId, hostReports.hostId),
          inArray(sessions.state, ["Suspended", "Stopping"]),
          hostIds === null ? undefined : inJsonList(hostReports.hostId, hostIds),
        ),
      )
      .groupBy(hostReports.hostId)
      .as("retained_totals");
    return db
      .select({
        ...getTableColumns(hostReports),
        reportedHealth: query<HostReportedHealth>`${hostReports.reportedHealth}`,
        reportedHealthDetail: hostHealthDetails.detail,
        disk_available_mib: hostDiskFree.diskAvailableMib,
        disk_floor_mib: hostDiskFree.diskFloorMib,
        boxesRunning: query<number>`coalesce(${totals.boxesRunning}, 0)`,
        boxesWarm: query<number>`coalesce(${totals.boxesWarm}, 0)`,
        boxesMemoryMib: query<number>`coalesce(${totals.memoryMib}, 0)`,
        boxesDiskMib: query<number>`coalesce(${totals.diskMib}, 0)`,
        boxesDiskAllowanceMib: query<number>`coalesce(${totals.diskAllowanceMib}, 0)`,
        retainedDiskMib: query<number>`coalesce(${retained.diskMib}, 0)`,
        unreportedMemoryMib: query<number>`coalesce(${retained.unreportedMemoryMib}, 0)`,
        unreportedDiskMib: query<number>`coalesce(${retained.unreportedDiskMib}, 0)`,
      })
      .from(hostReports)
      .leftJoin(totals, eq(totals.hostId, hostReports.hostId))
      .leftJoin(retained, eq(retained.hostId, hostReports.hostId))
      .leftJoin(hostHealthDetails, eq(hostHealthDetails.hostId, hostReports.hostId))
      .leftJoin(hostDiskFree, eq(hostDiskFree.hostId, hostReports.hostId))
      .where(and(hostIds === null ? undefined : inJsonList(hostReports.hostId, hostIds), listing?.where))
      .orderBy(...(listing?.orderBy ?? [asc(hostReports.createdAt), asc(hostReports.hostId)]))
      .limit(listing?.limit ?? -1)
      .all();
  }

  private unsnapshottedTurns(sessionId: string): string[] {
    const { turns } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const latest = db
      .$with("latest")
      .as(
        db
          .select({ createdAt: turns.createdAt, turnId: turns.turnId })
          .from(snapshotTable)
          .innerJoin(turns, eq(snapshotTable.turnId, turns.turnId))
          .where(eq(snapshotTable.sessionId, sessionId))
          .orderBy(desc(turns.createdAt), desc(turns.turnId))
          .limit(1),
      );
    return db
      .with(latest)
      .select({ turnId: turns.turnId })
      .from(turns)
      .where(
        and(
          eq(turns.sessionId, sessionId),
          eq(turns.state, "Completed"),
          notExists(
            db
              .select({ turnId: latest.turnId })
              .from(latest)
              .where(query`(${latest.createdAt}, ${latest.turnId}) >= (${turns.createdAt}, ${turns.turnId})`),
          ),
        ),
      )
      .orderBy(asc(turns.createdAt), asc(turns.turnId))
      .all()
      .map(({ turnId }) => turnId);
  }

  private settleSnapshotRequests(session: SessionRow, from: string, to: string, failedAt: string): void {
    const requests = durableDb(this.ctx.storage, tenantSchema)
      .select()
      .from(snapshotRequests)
      .where(eq(snapshotRequests.sessionId, session.session_id))
      .all();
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
    tenantId: string,
    session: SessionRow,
    bootVersion: string | null,
    hostId: string,
    offerSeconds: number,
    fetchSeconds: number,
    now: number,
    base: ReleaseBaseImage | null = null,
  ): Promise<
    | { kind: "Released"; image: BootImage; harnessVersion: string; host: HostEntry }
    | { kind: "NotReleased"; detail: string }
  > {
    const host = await hostOf(this.env.DB, tenantId, hostId);
    if (host === null)
      throw new Error(
        `turn of session ${session.session_id} is offered to host ${hostId}, which tenant ${tenantId} does not list`,
      );
    const release = await readRelease(this.env.RELEASES, now);
    if (release.kind === "Unreadable") {
      return {
        kind: "NotReleased",
        detail: `the published release is unreadable: ${release.detail}; ask the operator to publish a release with the release workflow, then send the turn again`,
      };
    }
    const released = bootFor(release, session.harness, bootVersion, host.architecture);
    const wanted = bootVersion === null ? session.harness : `${session.harness} ${bootVersion}`;
    if (base !== null && released?.kind !== "Layered") {
      return {
        kind: "NotReleased",
        detail: `the current release carries no ${wanted} harness layer for ${host.architecture}, so the prebuild of ${session.repository} cannot boot on its base image; ask the operator to publish a release that carries it, or start the session with noPrebuild`,
      };
    }
    const boot = base === null || released?.kind !== "Layered" ? released : { ...released, base };
    if (boot === undefined) {
      return {
        kind: "NotReleased",
        detail: `the current release carries no ${wanted} guest image for ${host.architecture}, the architecture of host ${host.name}; ask the operator to publish a release that carries it, then send the turn again`,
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
      harnessVersion: (boot.kind === "Layered" ? boot.layer : boot.image).harnessVersion,
      host,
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

  protected startedFor(triggerId: string, deliveryId: string): string | null {
    const {
      cancelledStartDeliveries: cancelled,
      queuedStartDeliveries: queued,
      sessionTriggerOrigins: placed,
    } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const row = db
      .select({ sessionId: placed.sessionId })
      .from(placed)
      .where(and(eq(placed.triggerId, triggerId), eq(placed.deliveryId, deliveryId)))
      .unionAll(
        db
          .select({ sessionId: queued.sessionId })
          .from(queued)
          .where(and(eq(queued.triggerId, triggerId), eq(queued.deliveryId, deliveryId))),
      )
      .unionAll(
        db
          .select({ sessionId: cancelled.sessionId })
          .from(cancelled)
          .where(and(eq(cancelled.triggerId, triggerId), eq(cancelled.deliveryId, deliveryId))),
      )
      .get();
    return row?.sessionId ?? null;
  }

  private deliveryStarted(startedBy: SessionStartedBy): boolean {
    return startedBy.kind === "Trigger" && this.startedFor(startedBy.triggerId, startedBy.deliveryId) !== null;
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
    const box = { boxMemoryMib: persona.boxMemoryMib, boxDiskMib: persona.boxDiskMib };
    const usages = this.listHostUsage(tenantId);
    const fleet = withReportedHealth(await listHosts(this.env, tenantId), usages);
    const hosts = this.harnessHosts(input.harness, fleet, usages).filter(
      (host) => eligible === null || eligible.has(host.hostId),
    );
    const placement = placeSession(
      this.takingHosts(runs, hosts, usages),
      usages,
      image.image,
      () => box,
      this.heldBoxes(),
      this.retainedDisks(),
    );
    const cause = placement.kind === "Refused" ? neverPlaceable(hosts, usages, image.image, box) : null;
    if (cause !== null) return { kind: "NeverPlaceable", cause };
    return {
      kind: "Admitted",
      image: image.image,
      hosts: fleet,
      usages,
      placement,
      start: {
        input: { ...input, start: { ...start, model: runs.model } },
        modelSource: runs.model_source,
        tags,
        box,
        boxRetention: start.boxRetention ?? persona.boxRetention,
      },
    };
  }

  protected async begin(
    tenantId: string,
    input: NewSession,
    now: number,
    eligible: ReadonlySet<string> | null = null,
    record?: (sessionId: string) => void,
    current: () => boolean = () => true,
  ): Promise<SessionStarted<StartedSession> | { kind: "NotFound" }> {
    const admitted = await this.admitStart(tenantId, input, now, eligible);
    if (admitted.kind !== "Admitted") return admitted;
    const { start, placement } = admitted;
    if (placement.kind === "Refused") return { kind: "Unplaced", hosts: placement.hosts };
    const session = startRow(newId(), start, placement.host.hostId, newId(), now);
    const stored = this.ctx.storage.transactionSync(() => {
      const refused = this.prebuildStartRefusal(input.start.repository, input.start.noPrebuild === true);
      if (refused !== null) return { kind: "Refused" as const, refused };
      if (!current()) return { kind: "Superseded" as const };
      return { kind: "Stored" as const, turn: this.insertStart(session, newId(), start, record) };
    });
    if (stored.kind === "Refused") return stored.refused;
    if (stored.kind === "Superseded") return { kind: "NotFound" };
    const { turn } = stored;
    await this.offerAfter(tenantId, session, turn, placement.evict);
    return {
      kind: "Started",
      started: {
        session: this.presentSession(tenantId, session.session_id),
        turn: toTurn(tenantId, turn, null, NONE_STALE),
      },
    };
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
    const inserted = this.ctx.storage.transactionSync(() => {
      const refused = this.prebuildStartRefusal(input.start.repository, input.start.noPrebuild === true);
      if (refused !== null) return refused;
      if (this.deliveryStarted(input.startedBy)) return false;
      if (claim !== null && claim() !== null) return false;
      durableDb(this.ctx.storage, tenantSchema)
        .insert(tenantSchema.queuedStarts)
        .values({
          sessionId,
          turnId,
          input: JSON.stringify(queued),
          boxDiskMib: queued.box.boxDiskMib,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      if (input.startedBy.kind === "Trigger") {
        const { triggerId, deliveryId } = input.startedBy;
        durableDb(this.ctx.storage, tenantSchema)
          .insert(tenantSchema.queuedStartDeliveries)
          .values({ sessionId, triggerId, deliveryId })
          .run();
      }
      return true;
    });
    if (inserted === false) return { kind: "NotFound" };
    if (inserted !== true) return inserted;
    const { hosts, usages } = admitted;
    await this.offerHeld(tenantId, null, {
      reads: { hosts, usages, held: this.heldBoxes() },
      refused: new Set(),
      evicts: true,
    });
    const placed = this.getTurn(tenantId, turnId);
    if (placed !== null)
      return { kind: "Started", started: { session: this.presentSession(tenantId, sessionId), turn: placed } };
    await this.wakeDiskShort(tenantId, [queued.box.boxDiskMib]);
    const session = this.presentSession(tenantId, sessionId);
    return { kind: "Started", started: { session, turn: session.lastTurn } };
  }

  changeMerged(input: TenantInput<"changeMerged">): TenantResult<"changeMerged">["merged"] {
    const { changeMerges, personas, sessionIssues, sessions } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const merge = and(eq(changeMerges.repository, input.repository), eq(changeMerges.pullNumber, input.pullNumber));
    const recorded = db.select({ pullNumber: changeMerges.pullNumber }).from(changeMerges).where(merge).get();
    if (recorded !== undefined) return { kind: "Recorded" };
    const rows = db
      .select({
        sessionId: sessions.sessionId,
        repository: sessions.repository,
        personaId: sessions.personaId,
        personaName: personas.name,
        model: sessions.model,
        model_source: query<ModelSource>`${sessions.modelSource}`,
      })
      .from(sessionIssues)
      .innerJoin(sessions, eq(sessions.sessionId, sessionIssues.sessionId))
      .leftJoin(personas, eq(personas.personaId, sessions.personaId))
      .where(and(eq(sessions.repository, input.repository), eq(sessionIssues.branch, input.branch)))
      .orderBy(sessions.createdAt, sessions.sessionId)
      .all();
    const [row, ...others] = rows;
    if (row === undefined) return { kind: "Unmatched" };
    if (others.length > 0) return { kind: "Ambiguous", sessionIds: rows.map(({ sessionId }) => sessionId) };
    const personaName = row.personaName;
    if (personaName === null) {
      throw new Error(
        `session ${row.sessionId} merged pull request ${input.pullNumber} on ${row.repository}, but its persona ${row.personaId} no longer exists, so the merge has no persona name to record`,
      );
    }
    const point = changeMergedPointOf(input.tenantId, {
      metric: CHANGE_MERGED_METRIC,
      at: new Date(input.mergedAt).toISOString(),
      value: 1,
      dimensions: {
        personaId: row.personaId,
        personaName,
        sessionId: row.sessionId,
        repository: row.repository,
        pull: String(input.pullNumber),
        ...(row.model_source === "Harness" ? {} : { model: row.model }),
      },
    });
    metricSink(this.env).write(point);
    this.ctx.storage.transactionSync(() => {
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
          repository: row.repository,
          commitRange: input.commitRange,
          sessionId: row.sessionId,
        },
        input.now,
      );
    });
    return { kind: "Recorded" };
  }

  private recordIssue(sessionId: string, issue: IssueOfSession | null): void {
    if (issue === null) return;
    durableDb(this.ctx.storage, tenantSchema)
      .insert(tenantSchema.sessionIssues)
      .values({ sessionId, ...issue })
      .run();
  }

  private insertStart(
    session: SessionRow,
    turnId: string,
    start: AdmittedStart,
    record?: (sessionId: string) => void,
  ): TurnRow {
    const { input, tags } = start;
    this.insertNamedSession(session);
    if (input.start.spineItem !== undefined) {
      durableDb(this.ctx.storage, tenantSchema)
        .insert(tenantSchema.sessionSpineItems)
        .values({ sessionId: session.session_id, spineItem: input.start.spineItem })
        .run();
    }
    const { sessionBoxMemory, sessionBoxDisk, sessionBoxRetention, sessionOrigins, sessionTriggerOrigins } =
      tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const sessionId = session.session_id;
    copyPersonaConnectors(this.ctx.storage, sessionId, session.persona_id);
    db.insert(sessionBoxMemory).values({ sessionId, boxMemoryMib: session.box_memory_mib }).run();
    db.insert(sessionBoxDisk).values({ sessionId, boxDiskMib: session.box_disk_mib }).run();
    db.insert(sessionBoxRetention).values({ sessionId, boxRetention: session.box_retention }).run();
    if (input.start.noPrebuild === true) db.insert(tenantSchema.sessionPrebuildOptOuts).values({ sessionId }).run();
    this.writeTags([sessionId], tags);
    if (input.startedBy.kind === "Turn") {
      this.recordProgress(input.startedBy.sessionId);
      db.insert(sessionOrigins)
        .values({ sessionId, originSessionId: input.startedBy.sessionId, originTurnId: input.startedBy.turnId })
        .run();
    }
    if (input.startedBy.kind === "Trigger") {
      db.insert(sessionTriggerOrigins)
        .values({ sessionId, triggerId: input.startedBy.triggerId, deliveryId: input.startedBy.deliveryId })
        .run();
    }
    record?.(session.session_id);
    return this.newTurn(
      session,
      session.host_id,
      session.box_id,
      { prompt: input.start.prompt },
      session.created_at,
      undefined,
      turnId,
    );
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
    this.ctx.storage.transactionSync(() => {
      for (const turn of queued.turns) {
        if (turn.state === "Offered") this.appendTurnFailed(sessionId, turn.turnId, "Cancelled", detail, now, false);
      }
      this.appendEvent({ event: kind === "Stopping" ? "SessionStopped" : "SessionArchived", sessionId }, now);
      this.deleteCancelledStart(sessionId);
    });
    return { kind, session: queued.session };
  }

  private deleteCancelledStart(sessionId: string): void {
    const { cancelledStartDeliveries, queuedStartDeliveries: queued, queuedStarts, triggers } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    db.insert(cancelledStartDeliveries)
      .select(
        db
          .select({ sessionId: queued.sessionId, triggerId: queued.triggerId, deliveryId: queued.deliveryId })
          .from(queued)
          .innerJoin(triggers, eq(triggers.triggerId, queued.triggerId))
          .where(eq(queued.sessionId, sessionId)),
      )
      .run();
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

  private queuedTurn(tenantId: string, turnId: string): Turn | null {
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
    if (owner === undefined) return null;
    return this.queuedRead(tenantId, owner.session_id)?.turns.find((turn) => turn.turnId === turnId) ?? null;
  }

  private queuedRead(tenantId: string, sessionId: string): QueuedRead | null {
    const row = this.queuedStartRow("session_id", sessionId);
    if (row === null) return null;
    const { input, tags, boxRetention, boxId, issue } = row.start;
    const queuedTurn = (turnId: string, { prompt, goal }: TurnSend, createdAt: number): Turn =>
      TurnSchema.parse({
        turnId,
        tenantId,
        sessionId,
        boxId,
        prompt,
        ...(goal === undefined ? {} : { goal }),
        lineCount: 0,
        createdAt,
        updatedAt: createdAt,
        ...(row.failed_at === null
          ? { state: "Offered" }
          : { state: "Failed", reason: row.failure_reason, detail: row.failure_detail, failedAt: row.failed_at }),
      });
    const first = queuedTurn(row.turn_id, { prompt: input.start.prompt }, row.created_at);
    const queuedSends = this.queuedSends(sessionId);
    const sends = queuedSends.map((send) => queuedTurn(send.turn_id, JSON.parse(send.send), send.created_at));
    const lastTurn = sends.at(-1) ?? first;
    const session = SessionSchema.parse({
      sessionId,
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
      state: "Queued",
      lastTurnId: lastTurn.turnId,
      lastTurnState: lastTurn.state,
      lastTurnAt: iso(lastTurn.createdAt),
      lastTurn,
      createdAt: row.created_at,
      updatedAt: lastTurn.createdAt,
    });
    return { session, turns: [first, ...sends] };
  }

  private insertNamedSession(session: SessionRow): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const name = drawName(
      (candidate) =>
        db
          .select({ name: sessions.name })
          .from(sessions)
          .where(and(eq(sessions.name, candidate), query`${sessions.state} != 'Archived'`))
          .get() === undefined,
    );
    db.insert(sessions)
      .values({
        sessionId: session.session_id,
        name,
        principalId: session.principal_id,
        hostId: session.host_id,
        boxId: session.box_id,
        personaId: session.persona_id,
        repository: session.repository,
        harness: session.harness,
        harnessVersion: session.harness_version,
        model: session.model,
        modelSource: session.model_source,
        state: session.state,
        lastLineSeq: session.last_line_seq,
        endpoint: session.endpoint,
        createdAt: session.created_at,
        updatedAt: session.updated_at,
      })
      .run();
  }

  private wakeName(sessionId: string): string | null {
    const { sessions } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const row = db
      .select({ state: sessions.state, name: sessions.name })
      .from(sessions)
      .where(eq(sessions.sessionId, sessionId))
      .get();
    if (row === undefined) return null;
    const { state, name } = row;
    const free = (candidate: string): boolean =>
      db
        .select({ sessionId: sessions.sessionId })
        .from(sessions)
        .where(and(eq(sessions.name, candidate), ne(sessions.state, "Archived"), ne(sessions.sessionId, sessionId)))
        .get() === undefined;
    if (state !== "Archived" || name === null || free(name)) return name;
    return drawName(free);
  }

  private recordProgress(sessionId: string): void {
    const { subscriptions } = tenantSchema;
    durableDb(this.ctx.storage, tenantSchema)
      .update(subscriptions)
      .set({ startRefusalsInARow: 0 })
      .where(and(eq(subscriptions.sessionId, sessionId), gt(subscriptions.startRefusalsInARow, 0)))
      .run();
  }

  private claimed(sessionId: string, claim: Claim | null): SendRefusal | null {
    if (claim === null) return null;
    if (this.sessionRow(sessionId)?.state === "Failed") return { kind: "Failed", ...this.sessionFailure(sessionId) };
    return claim();
  }

  private committed(
    sessionId: string,
    claim: Claim | null,
    commit: () => TurnRow | SendRefusal,
  ): TurnRow | SendRefusal {
    return this.ctx.storage.transactionSync(() =>
      this.deleting.has(sessionId) ||
      (this.sessionRow(sessionId) === null && this.queuedStartRow("session_id", sessionId) === null)
        ? { kind: "NotFound" }
        : (this.claimed(sessionId, claim) ?? commit()),
    );
  }

  private sendWaiting(
    tenantId: string,
    session: SessionRow,
    send: TurnSend,
    caller: TenantInput<"sendTurn">["caller"],
    now: number,
    claim: Claim | null,
    onCreated: (turnId: string) => void,
  ): Sent {
    const turn = this.committed(session.session_id, claim, () => {
      if (caller.kind === "Turn") this.recordProgress(caller.sessionId);
      const created = this.newTurn(session, session.host_id, session.box_id, send, now, caller);
      onCreated(created.turn_id);
      return created;
    });
    if ("kind" in turn) return turn;
    return { kind: "Sent", turn: toTurn(tenantId, turn, null, NONE_STALE) };
  }

  private sendQueued(
    tenantId: string,
    sessionId: string,
    send: TurnSend,
    caller: TenantInput<"sendTurn">["caller"],
    now: number,
    claim: Claim | null,
  ): Sent {
    const turnId = newId();
    const refused = this.ctx.storage.transactionSync(() => {
      const refusal = this.claimed(sessionId, claim);
      if (refusal !== null) return refusal;
      if (caller.kind === "Turn") this.recordProgress(caller.sessionId);
      const { queuedStarts, queuedStartSends } = tenantSchema;
      const db = durableDb(this.ctx.storage, tenantSchema);
      db.insert(queuedStartSends)
        .values({ turnId, sessionId, send: JSON.stringify(send), caller: JSON.stringify(caller), createdAt: now })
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
    caller: TenantInput<"sendTurn">["caller"],
    hosts: HostRecord[],
    now: number,
    claim: Claim | null = null,
    onRefused: SendRefusedBy = () => undefined,
    onCreated: (turnId: string) => void = () => undefined,
  ): Promise<Sent> {
    const draining = await deployDraining(this.env.RELEASES);
    const runs = await this.sendModel(tenantId, sessionId, send);
    const placed = this.sessionRow(sessionId);
    const session = placed ?? this.queuedStartRow("session_id", sessionId)?.session ?? null;
    if (session === null || runs === null || this.deleting.has(sessionId)) return { kind: "NotFound" };
    if (session.state === "Failed") return { kind: "Failed", ...this.sessionFailure(sessionId) };
    const checksModel = send.model !== undefined || runs.model_source === "Persona";
    const refused = this.credentialRefusal(session.persona_id, session.harness, runs, checksModel, now);
    if (refused !== null) return refused;
    if (draining) return { kind: "Draining" };
    if (placed === null) return this.sendQueued(tenantId, sessionId, send, caller, now, claim);
    if (session.state === "Stopping" || this.inFlightTurns(sessionId).length > 0)
      return this.sendWaiting(tenantId, session, send, caller, now, claim, onCreated);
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
      const boxId = session.box_id;
      const turn = this.runTurn(session, session.host_id, boxId, send, caller, now, claim, onCreated);
      if ("kind" in turn) return turn;
      await this.offer(tenantId, { ...session, box_id: boxId }, turn);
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
      return this.sendWaiting(tenantId, current, send, caller, now, claim, onCreated);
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
        () => boxSizeOf(current),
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
      isCold(current.state) &&
      (this.fitsSomeHost(
        placement.hosts.flatMap(({ reason, host }) =>
          reason === "Paused" && usages.some(({ hostId }) => hostId === host.hostId) ? [host] : [],
        ),
        usages,
        image.image,
        boxSizeOf(current),
      ) ||
        !placement.hosts.some(({ reason }) => reason === "UnderPressure")) &&
      this.fitsSomeHost(admitted, usages, image.image, boxSizeOf(current));
    if (placement.kind === "Refused" && !held && !awaitsNewerHost) {
      const unplaced: Extract<Sent, { kind: "Unplaced" }> = { kind: "Unplaced", hosts: placement.hosts };
      onRefused({ box: boxSizeOf(current), architectures: image.image.architectures }, current, unplaced);
      return unplaced;
    }
    if (placement.kind === "Refused") {
      const waiting = this.sendWaiting(tenantId, current, send, caller, now, claim, onCreated);
      if (waiting.kind !== "Sent") return waiting;
      this.holdsTurn(current, waiting.turn.turnId, placement, undiscarded, usages, image.image, now);
      if (!isCold(current.state)) await this.discardBox(sessionId, current.host_id, current.box_id);
      await this.wakeDiskShort(tenantId, [current.box_disk_mib]);
      return waiting;
    }
    if (current.state === "Suspended" && placement.evict.length > 0) {
      const waiting = this.sendWaiting(tenantId, current, send, caller, now, claim, onCreated);
      if (waiting.kind === "Sent") await this.evictBoxes(tenantId, placement.evict, now);
      return waiting;
    }
    const hostId = placement.host.hostId;
    const boxId = newId();
    const turn = this.committed(sessionId, claim, () => {
      this.settleSnapshotRequests(current, from, placement.host.name, iso(now));
      return this.runTurn(current, hostId, boxId, send, caller, now, null, onCreated);
    });
    if ("kind" in turn) return turn;
    await this.discardLeftDisk(sessionId, hostId);
    if (!isCold(current.state)) await this.discardBox(sessionId, current.host_id, current.box_id);
    await this.offerAfter(tenantId, { ...current, host_id: hostId, box_id: boxId }, turn, placement.evict, current);
    return { kind: "Sent", turn: this.presentTurn(tenantId, turn.turn_id) };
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
    const layered = this.setupBuild(session.session_id) === null ? null : await this.layerHostIds(tenantId);
    const discarding = this.discardingHosts(session.session_id);
    const hosts = (await this.hostRecords(tenantId, session.harness)).filter(
      (host) =>
        host.hostId !== session.host_id &&
        movable &&
        (layered === null || (layered.has(host.hostId) && host.architecture === PREBUILD_ARCHITECTURE)),
    );
    const usages = this.listHostUsage(tenantId);
    const placement = placeSession(
      this.takingHosts(turn, hosts, usages).filter((host) => !discarding.has(host.hostId)),
      usages,
      image.image,
      () => boxSizeOf(session),
      this.heldBoxes().filter((each) => each.sessionId !== session.session_id),
      this.retainedDisks().filter((each) => each.sessionId !== session.session_id),
    );
    if (this.holdsTurn(session, turn.turn_id, placement, hosts, usages, image.image, now)) {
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
    const hostId = placement.host.hostId;
    const boxId = newId();
    this.settleSnapshotRequests(session, from, placement.host.name, iso(now));
    this.ctx.storage.transactionSync(() => {
      const { sessions } = tenantSchema;
      durableDb(this.ctx.storage, tenantSchema)
        .update(sessions)
        .set({ hostId, boxId, updatedAt: now })
        .where(eq(sessions.sessionId, session.session_id))
        .run();
      durableDb(this.ctx.storage, tenantSchema)
        .update(turns)
        .set({ hostId, boxId, updatedAt: now })
        .where(eq(turns.turnId, turn.turn_id))
        .run();
    });
    await this.discardLeftDisk(session.session_id, hostId);
    await this.discardBox(session.session_id, session.host_id, session.box_id);
    const moved = { ...session, host_id: hostId, box_id: boxId };
    if (placement.evict.length > 0) return this.evictFirst(tenantId, moved, turn, placement.evict);
    const offer = await this.armOffer(tenantId, moved, turn);
    if (offer === null) return null;
    return { hostId, offer };
  }

  private keptDisk(sessionId: string): { hostId: string; boxId: string } | undefined {
    const { suspendedDisks } = tenantSchema;
    return durableDb(this.ctx.storage, tenantSchema)
      .select({ hostId: turns.hostId, boxId: turns.boxId })
      .from(suspendedDisks)
      .innerJoin(turns, and(eq(turns.sessionId, suspendedDisks.sessionId), eq(turns.boxId, suspendedDisks.boxId)))
      .where(eq(suspendedDisks.sessionId, sessionId))
      .limit(1)
      .get();
  }

  private async discardLeftDisk(sessionId: string, movedTo: string): Promise<void> {
    const kept = this.keptDisk(sessionId);
    if (kept !== undefined && kept.hostId !== movedTo) await this.discardBox(sessionId, kept.hostId, kept.boxId);
  }

  private async discardBox(sessionId: string, hostId: string, boxId: string): Promise<void> {
    durableDb(this.ctx.storage, tenantSchema)
      .insert(tenantSchema.pendingDiscards)
      .values({ sessionId, hostId, boxId })
      .onConflictDoNothing()
      .run();
    await this.host(hostId).send({ type: "BoxDiscard", sessionId, boxId });
  }

  private async evictFirst(tenantId: string, session: SessionRow, turn: TurnRow, victims: HeldBox[]): Promise<null> {
    await this.offerAfter(tenantId, session, turn, victims);
    return null;
  }

  private runTurn(
    session: SessionRow,
    hostId: string,
    boxId: string,
    send: TurnSend,
    caller: TenantInput<"sendTurn">["caller"],
    now: number,
    claim: Claim | null,
    onCreated: (turnId: string) => void,
  ): TurnRow | SendRefusal {
    return this.committed(session.session_id, claim, () => {
      if (caller.kind === "Turn") this.recordProgress(caller.sessionId);
      const { sessions } = tenantSchema;
      durableDb(this.ctx.storage, tenantSchema)
        .update(sessions)
        .set({ state: "Running", name: this.wakeName(session.session_id), hostId, boxId, updatedAt: now })
        .where(eq(sessions.sessionId, session.session_id))
        .run();
      const created = this.newTurn(session, hostId, boxId, send, now, caller);
      onCreated(created.turn_id);
      return created;
    });
  }

  private steerProjection(turnId: string, ended: boolean): (row: typeof tenantSchema.steers.$inferSelect) => Steer {
    return ({ steerId, prompt, createdAt, delivered }) => {
      const state: SteerState = delivered === 1 ? "Delivered" : ended ? "TurnEnded" : "Pending";
      return { steerId, turnId, prompt, state, createdAt };
    };
  }

  protected async steerTurn(tenantId: string, turnId: string, prompt: string, now: number): Promise<SteerSent> {
    const turn = this.getTurn(tenantId, turnId);
    if (turn === null) return { kind: "NotFound" };
    if (turn.state !== "Running") return { kind: "NotRunning", state: turn.state };
    const session = this.sessionRow(turn.sessionId);
    if (session === null) throw new Error(`turn ${turnId} has no session ${turn.sessionId}`);
    if (session.harness !== "ClaudeCode") return { kind: "Unsupported" };
    const { personaFiles, steers } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const held = db
      .select({ digest: personaFiles.digest })
      .from(personaFiles)
      .where(and(eq(personaFiles.personaId, session.persona_id), eq(personaFiles.path, STEER_SETTINGS_PATH)))
      .get();
    if ((await this.mergedSteerSettings(tenantId, session, held?.digest ?? null)) === null) {
      return { kind: "Unsupported" };
    }
    if (this.turnRow(turnId)?.state !== "Running") return { kind: "NotRunning", state: turn.state };
    const steerId = newId();

    db.insert(steers).values({ steerId, turnId, prompt, createdAt: now, delivered: 0 }).run();
    return { kind: "Sent", steer: { steerId, turnId, prompt, state: "Pending", createdAt: now } };
  }

  protected listSteers({
    tenantId,
    turnId,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
    state,
  }: TenantInput<"listSteers">): TenantResult<"listSteers"> {
    const turn = this.getTurn(tenantId, turnId);
    if (turn === null) return { steers: null, nextCursor: null };
    const ended = turn.state !== "Running" && turn.state !== "Offered";
    const steerOf = this.steerProjection(turnId, ended);
    const { steers } = tenantSchema;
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
      .where(and(eq(steers.turnId, turnId), searched(search, steers.prompt), inState, page.where))
      .orderBy(...page.orderBy)
      .limit(limit + 1)
      .all();
    const { items, nextCursor } = pageOf(rows, limit, order, (row) => ({ id: row.steerId, key: row[field] }), steerOf);
    return { steers: items, nextCursor };
  }

  protected takeSteers(turnId: string): SteersTaken {
    return this.ctx.storage.transactionSync(() => {
      if (this.turnRow(turnId)?.state !== "Running") return { kind: "Closed" };
      const { steers } = tenantSchema;
      const db = durableDb(this.ctx.storage, tenantSchema);
      const pending = db
        .select()
        .from(steers)
        .where(and(eq(steers.turnId, turnId), eq(steers.delivered, 0)))
        .orderBy(asc(steers.createdAt), asc(steers.steerId))
        .all()
        .map(this.steerProjection(turnId, false));
      if (pending.length === 0) return { kind: "Taken", prompts: [] };

      db.update(steers)
        .set({ delivered: 1 })
        .where(
          inJsonList(
            steers.steerId,
            pending.map((steer) => steer.steerId),
          ),
        )
        .run();
      return { kind: "Taken", prompts: pending.map((steer) => steer.prompt) };
    });
  }

  private async mergedSteerSettings(
    tenantId: string,
    session: SessionRow,
    digest: string | null,
  ): Promise<string | null> {
    const blob = digest === null ? null : await this.env.STORE.get(personaFileKey(tenantId, digest));
    if (digest !== null && blob === null) {
      throw new Error(
        `persona file ${STEER_SETTINGS_PATH} of session ${session.session_id} is gone from object storage`,
      );
    }
    return steerSettings(blob === null ? null : await blob.text());
  }

  private async steerInbox(
    tenantId: string,
    session: SessionRow,
    turnId: string,
    personaFiles: PersonaFileDownload[],
    turnKey: CryptoKey,
    seconds: number,
    now: number,
  ): Promise<{ connector: DispatchConnector; personaFiles: PersonaFileDownload[] } | null> {
    if (session.harness !== "ClaudeCode") return null;
    const held = personaFiles.find((file) => file.path === STEER_SETTINGS_PATH);
    const merged = await this.mergedSteerSettings(tenantId, session, held?.digest ?? null);
    if (merged === null) return null;
    const bytes = new Uint8Array(new TextEncoder().encode(merged));
    const digest = await sha256Hex(bytes);
    await this.env.STORE.put(personaFileKey(tenantId, digest), bytes);
    const signer = signerOf(
      this.env,
      this.env.R2_BUCKET_NAME,
      this.env.R2_ACCESS_KEY_ID,
      this.env.R2_SECRET_ACCESS_KEY,
    );
    const settings: PersonaFileDownload = {
      path: STEER_SETTINGS_PATH,
      mediaType: UNTYPED_PERSONA_FILE,
      digest,
      sizeBytes: bytes.byteLength,
      downloadUrl: await signer.presign("GET", personaFileKey(tenantId, digest), seconds, new Date(now)),
      downloadExpiresAt: iso(now + seconds * 1000),
    };
    const turn = encodeURIComponent(turnId);
    return {
      connector: {
        connectorId: STEER_CONNECTOR_ID,
        url: `${session.endpoint}/v1/turns/${turn}/steer-inbox`,
        tokenUrl: `${session.endpoint}/v1/turns/${turn}/connectors/${STEER_CONNECTOR_ID}/token`,
        tokenCredential: await turnToken(turnKey, tenantId, turnId, STEER_CONNECTOR_ID),
      },
      personaFiles: [...personaFiles.filter((file) => file.path !== STEER_SETTINGS_PATH), settings],
    };
  }

  protected cancelTurn(tenantId: string, turnId: string, cancelledBy: string, now: number): CancelTurn {
    return this.ctx.storage.transactionSync(() => {
      const turn = this.getTurn(tenantId, turnId);
      if (turn === null) return this.cancelQueued(tenantId, turnId, cancelledBy, now);
      if (!this.waitingTurns(turn.sessionId).includes(turnId)) return { kind: "NotWaiting", state: turn.state };
      this.cancelWaiting(turn.sessionId, turnId, "Cancelled", `${cancelledBy} cancelled the turn while it waited`, now);
      const settled = this.sessionRow(turn.sessionId);
      if (settled !== null && this.inFlightTurns(turn.sessionId).length === 0) {
        this.scheduleStep(turn.sessionId, settled.state, now);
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
    const ended = cancelsStart ? queued.turns : [turn];
    for (const each of ended) this.appendTurnFailed(each.sessionId, each.turnId, "Cancelled", detail, now, false);
    const { queuedStarts, queuedStartSends } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    if (cancelsStart) this.deleteCancelledStart(turn.sessionId);
    else {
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
    const session = this.sessionRow(sessionId);
    if (session === null) return this.dropQueuedStart(tenantId, sessionId, "Stopping", now);
    if (session.state === "Archived") return { kind: "Archived" };
    if (session.state === "Stopping") {
      this.retireSession(sessionId, "Stop");
      durableDb(this.ctx.storage, tenantSchema)
        .delete(tenantSchema.boxSuspends)
        .where(eq(tenantSchema.boxSuspends.sessionId, sessionId))
        .run();
      if (cancelledBy !== null) {
        const detail = `${cancelledBy} stopped the session and cancelled the turn while it waited for the session to stop`;
        this.ctx.storage.transactionSync(() => {
          for (const turnId of this.waitingTurns(sessionId))
            this.cancelWaiting(sessionId, turnId, "Cancelled", detail, now);
        });
      }
      if (this.evictionCancelPending(session))
        return { kind: "Stopping", session: this.presentSession(tenantId, sessionId) };
      const pending = durableDb(this.ctx.storage, tenantSchema)
        .select()
        .from(snapshotRequests)
        .where(eq(snapshotRequests.sessionId, sessionId))
        .all();
      const live: typeof pending = [];
      for (const request of pending) {
        if (this.uploadSecondsLeft(request.createdAt, now) >= 1) {
          live.push(request);
          continue;
        }
        const { createdAt: _, ...expired } = request;
        const detail = `the host had not answered snapshot ${expired.snapshotId} when its upload URLs expired, so stopping the session again gave it up`;
        this.recordSnapshotFailure(expired, "NotAnswered", detail, iso(now));
      }
      if (live.length === 0) {
        await this.stopBox(tenantId, session);
        return { kind: "Stopping", session: this.presentSession(tenantId, sessionId) };
      }
      const stoppingOnBox = (): SessionRow | null => {
        const current = this.sessionRow(sessionId);
        return current?.state === "Stopping" && current.box_id === session.box_id && current.host_id === session.host_id
          ? current
          : null;
      };
      for (const request of live) {
        const order = await this.snapshotOrder(request, request.createdAt);
        const current = stoppingOnBox();
        if (current === null) return { kind: "Stopping", session: this.presentSession(tenantId, sessionId) };
        const stillPending = durableDb(this.ctx.storage, tenantSchema)
          .select({ snapshotId: tenantSchema.snapshotRequests.snapshotId })
          .from(tenantSchema.snapshotRequests)
          .where(eq(tenantSchema.snapshotRequests.snapshotId, request.snapshotId))
          .get();
        if (stillPending === undefined) continue;
        await this.host(current.host_id).send(order);
      }
      return { kind: "Stopping", session: this.presentSession(tenantId, sessionId) };
    }
    if (session.state === "Stopped" || session.state === "Failed") {
      const held = session.state === "Stopped" ? this.waitingTurns(sessionId) : [];
      if (held[0] !== undefined && cancelledBy === null) return { kind: "InFlight", turnId: held[0] };
      this.retireSession(sessionId, "Stop");
      const detail = `${cancelledBy} stopped the session and cancelled the turn while it waited for a box`;
      this.ctx.storage.transactionSync(() => {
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
      this.ctx.storage.transactionSync(() => {
        for (const turnId of this.waitingTurns(sessionId))
          this.cancelWaiting(sessionId, turnId, "Cancelled", waited, now);
      });
      const detail = `${cancelledBy} stopped the session and cancelled the turn while it was ${turn.state}`;
      await this.failTurn(tenantId, running, "Cancelled", detail, iso(now), "Stopping");
      if (turn.state === "Running") {
        await this.host(session.host_id).send({ type: "TurnCancel", turnId: running });
      }
    }
    this.setSessionState(sessionId, "Stopping", now);
    this.retireSession(sessionId, "Stop");
    const stopping = { ...session, state: "Stopping", updated_at: now };
    await this.stopBox(tenantId, stopping);
    return { kind: "Stopping", session: this.presentSession(tenantId, sessionId) };
  }

  protected retireSession(sessionId: string, _by: "Stop" | "Archive"): void {
    cancelResend(this.ctx.storage, sessionId);
    cancelWakes(this.ctx.storage, sessionId);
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
    const storageKeys = this.ctx.storage.transactionSync(() => {
      for (const turnId of this.waitingTurns(sessionId)) {
        if (this.survivesArchive(turnId)) continue;
        this.cancelWaiting(sessionId, turnId, "Cancelled", detail, now);
      }
      if (by === "Person") this.retireSession(sessionId, "Archive");
      for (const { hostId, boxId } of discards) {
        db.insert(tenantSchema.pendingDiscards).values({ sessionId, hostId, boxId }).onConflictDoNothing().run();
      }
      const unstored = db
        .select({ storageKey: snapshotRequests.storageKey })
        .from(snapshotRequests)
        .where(eq(snapshotRequests.sessionId, sessionId))
        .union(
          db
            .select({ storageKey: snapshotFailures.storageKey })
            .from(snapshotFailures)
            .where(and(eq(snapshotFailures.sessionId, sessionId), ne(snapshotFailures.storageKey, ""))),
        )
        .all();
      const stored = this.storedSnapshots(sessionId);
      const storageKeys = [...unstored, ...stored].map(({ storageKey }) => storageKey);
      if (session.state !== "Archived") this.setSessionState(sessionId, "Archived", now);
      db.delete(tenantSchema.suspendedDisks).where(eq(tenantSchema.suspendedDisks.sessionId, sessionId)).run();
      for (const storageKey of storageKeys) {
        db.insert(tenantSchema.snapshotDeletions)
          .values({ storageKey, attempts: 0, retryAt: now })
          .onConflictDoUpdate({
            target: tenantSchema.snapshotDeletions.storageKey,
            set: { attempts: 0, retryAt: now },
          })
          .run();
      }
      this.releaseSnapshots(stored);
      this.queueLegacyPacks(
        tenantId,
        stored.map(({ storageKey }) => storageKey),
        now,
      );
      db.delete(snapshotFailures).where(eq(snapshotFailures.sessionId, sessionId)).run();
      db.delete(snapshotRequests).where(eq(snapshotRequests.sessionId, sessionId)).run();
      return storageKeys;
    });
    if (storageKeys.length > 0) await this.armAlarm();
    for (const { hostId, boxId } of discards) await this.host(hostId).send({ type: "BoxDiscard", sessionId, boxId });
    if (storageKeys.length > 0) await this.flushSnapshotDeletions(tenantId, now);
    return { kind: "Archived", session: this.presentSession(tenantId, sessionId) };
  }

  protected async takeDueSteps(tenantId: string, now: number): Promise<void> {
    const { sessionLifecycleDues } = tenantSchema;
    const due = durableDb(this.ctx.storage, tenantSchema)
      .select({ sessionId: sessionLifecycleDues.sessionId, step: sessionLifecycleDues.step })
      .from(sessionLifecycleDues)
      .where(lte(sessionLifecycleDues.dueAt, now))
      .orderBy(asc(sessionLifecycleDues.dueAt), asc(sessionLifecycleDues.sessionId))
      .all();
    for (const { sessionId, step } of due) {
      if (!isLifecycleStep(step)) throw new Error(`session ${sessionId} is due the unknown lifecycle step ${step}`);
      await this.takeStep(tenantId, sessionId, step, now);
    }
  }

  private async takeStep(tenantId: string, sessionId: string, step: LifecycleStep, now: number): Promise<void> {
    const { sessionLifecycleDues } = tenantSchema;
    const session = this.ctx.storage.transactionSync(() => {
      const taken = durableDb(this.ctx.storage, tenantSchema)
        .delete(sessionLifecycleDues)
        .where(
          and(
            eq(sessionLifecycleDues.sessionId, sessionId),
            eq(sessionLifecycleDues.step, step),
            lte(sessionLifecycleDues.dueAt, now),
          ),
        )
        .returning({ sessionId: sessionLifecycleDues.sessionId })
        .get();
      if (taken === undefined) return null;
      const current = this.sessionRow(sessionId);
      if (current === null) return null;
      const turnInFlight = this.inFlightTurns(sessionId).length > 0;
      const awaitsTurn = this.awaitsTurn(sessionId);
      if (!stepDue(step, { state: current.state, turnInFlight, awaitsTurn })) return null;
      if (step === "Archive") return current;
      this.setSessionState(sessionId, "Stopping", now);
      if (step === "Suspend") this.markSuspend(current);
      return current;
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
    const { pendingDiscards } = tenantSchema;
    const rows = durableDb(this.ctx.storage, tenantSchema)
      .select({ hostId: pendingDiscards.hostId })
      .from(pendingDiscards)
      .where(eq(pendingDiscards.sessionId, sessionId))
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

  private async deleteArchived(tenantId: string, sessionId: string, now: number): Promise<SessionDeleted> {
    if (this.setupBuild(sessionId) !== null) return { kind: "NotStopped", state: "Archived" };
    const archived = await this.archiveSession(tenantId, sessionId, now);
    if (archived.kind !== "Archived") return archived;
    const db = durableDb(this.ctx.storage, tenantSchema);
    await deleteTranscript(this.env.STORE, transcriptPrefix(tenantId, sessionId));
    const deleted = this.ctx.storage.transactionSync(() => {
      const gone = db
        .delete(tenantSchema.triggers)
        .where(
          or(
            inArray(
              tenantSchema.triggers.triggerId,
              db
                .select({ triggerId: tenantSchema.triggerSessionTargets.triggerId })
                .from(tenantSchema.triggerSessionTargets)
                .where(eq(tenantSchema.triggerSessionTargets.sessionId, sessionId)),
            ),
            inArray(
              tenantSchema.triggers.triggerId,
              db
                .select({ triggerId: tenantSchema.triggerHandovers.triggerId })
                .from(tenantSchema.triggerHandovers)
                .where(eq(tenantSchema.triggerHandovers.sessionId, sessionId)),
            ),
          ),
        )
        .returning({ triggerId: tenantSchema.triggers.triggerId, source: tenantSchema.triggers.source })
        .all();
      db.delete(tenantSchema.sessions).where(eq(tenantSchema.sessions.sessionId, sessionId)).run();
      return gone;
    });
    if (deleted.length > 0) await this.armAlarm();
    const triggerIds = deleted.filter((gone) => gone.source !== "Schedule").map((gone) => gone.triggerId);
    return { kind: "Deleted", triggerIds };
  }

  private async collectSnapshots(tenantId: string, stored: SnapshotRequestRow, now: number): Promise<void> {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const open = db
      .select({ snapshotId: snapshotRequests.snapshotId })
      .from(snapshotRequests)
      .where(eq(snapshotRequests.sessionId, stored.sessionId))
      .limit(1)
      .get();
    if (open !== undefined) return;
    const failed = db
      .select({ storageKey: snapshotFailures.storageKey })
      .from(snapshotFailures)
      .where(
        and(
          eq(snapshotFailures.sessionId, stored.sessionId),
          lt(snapshotFailures.snapshotSeq, stored.snapshotSeq),
          ne(snapshotFailures.storageKey, ""),
        ),
      )
      .all();
    const older = this.storedSnapshots(stored.sessionId, stored.snapshotSeq);
    await this.deleteObjects([...(await this.objectKeys(older)), ...(await this.objectKeys(failed))]);
    const queued = this.ctx.storage.transactionSync(() => {
      this.releaseSnapshots(older);
      return this.queueLegacyPacks(
        tenantId,
        older.map(({ storageKey }) => storageKey),
        now,
      );
    });
    if (queued) await this.flushSnapshotDeletions(tenantId, now);
  }

  private releaseSnapshots(snapshots: { snapshotId: string }[]): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    for (const snapshot of snapshots) {
      db.delete(snapshotTable).where(eq(snapshotTable.snapshotId, snapshot.snapshotId)).run();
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

  private legacySnapshotHeld(): boolean {
    const { snapshots } = tenantSchema;
    const held = durableDb(this.ctx.storage, tenantSchema)
      .select({ snapshotId: snapshots.snapshotId })
      .from(snapshots)
      .where(like(snapshots.storageKey, `%${LEGACY_SNAPSHOT_PATH}%`))
      .get();
    return held !== undefined;
  }

  private queueLegacyPacks(tenantId: string, removed: readonly string[], now: number): boolean {
    if (!removed.some(legacySnapshot)) return false;
    if (this.legacySnapshotHeld()) return false;
    const { snapshotDeletions } = tenantSchema;
    durableDb(this.ctx.storage, tenantSchema)
      .insert(snapshotDeletions)
      .values({ storageKey: packsPrefix(tenantId), attempts: 0, retryAt: now })
      .onConflictDoUpdate({ target: snapshotDeletions.storageKey, set: { attempts: 0, retryAt: now } })
      .run();
    return true;
  }

  private async deletePacks(prefix: string): Promise<void> {
    if (this.legacySnapshotHeld()) return;
    for (;;) {
      const listed = await this.env.STORE.list({ prefix });
      await this.deleteObjects(listed.objects.map(({ key }) => key));
      if (!listed.truncated) return;
    }
  }

  private async deleteObjects(keys: string[]): Promise<void> {
    for (let start = 0; start < keys.length; start += STORE_DELETE_BATCH) {
      await this.env.STORE.delete(keys.slice(start, start + STORE_DELETE_BATCH));
    }
  }

  private storedSnapshots(sessionId: string, before?: number): { snapshotId: string; storageKey: string }[] {
    return durableDb(this.ctx.storage, tenantSchema)
      .select({ snapshotId: snapshotTable.snapshotId, storageKey: snapshotTable.storageKey })
      .from(snapshotTable)
      .where(
        and(
          eq(snapshotTable.sessionId, sessionId),
          before === undefined ? undefined : lt(snapshotTable.snapshotSeq, before),
        ),
      )
      .all();
  }

  private snapshotOrTeardown(
    sessionId: string,
    boxId: string,
    turnId: string,
  ): Extract<BoxOrder, { type: "BoxTeardown" | "BoxSuspend" }> | "Snapshot" | null {
    const pending = durableDb(this.ctx.storage, tenantSchema)
      .select({ snapshotId: snapshotRequests.snapshotId })
      .from(snapshotRequests)
      .where(eq(snapshotRequests.sessionId, sessionId))
      .limit(1)
      .get();
    if (pending !== undefined) return null;
    if (!this.snapshotHeld(sessionId, turnId)) return "Snapshot";
    return this.suspending({ session_id: sessionId, box_id: boxId })
      ? { type: "BoxSuspend", sessionId, boxId }
      : { type: "BoxTeardown", sessionId, boxId };
  }

  private snapshotHeld(sessionId: string, turnId: string): boolean {
    const held = durableDb(this.ctx.storage, tenantSchema)
      .select({ snapshotId: snapshotTable.snapshotId })
      .from(snapshotTable)
      .where(and(eq(snapshotTable.sessionId, sessionId), eq(snapshotTable.turnId, turnId)))
      .limit(1)
      .get();
    return held !== undefined;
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
    const order = this.snapshotOrTeardown(session.session_id, session.box_id, latest.turn_id);
    if (order === null) return;
    if (order === "Snapshot") return this.requestSnapshot(tenantId, session, latest);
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
    if (session.state === "Suspended" || session.state === "Archived") return null;
    if (session.state !== "Idle" && session.state !== "Stopping") {
      return refused(
        `host ${hostId} answered BoxSuspended for box ${message.boxId} while session ${message.sessionId} was ${session.state}`,
      );
    }
    const now = Date.now();
    const disks = tenantSchema.suspendedDisks;
    this.ctx.storage.transactionSync(() => {
      this.forgetHeldBox(hostId, session.session_id);
      this.setSessionState(session.session_id, "Suspended", now);
      durableDb(this.ctx.storage, {})
        .insert(disks)
        .values({
          sessionId: session.session_id,
          boxId: message.boxId,
          diskBytes: message.diskBytes,
          retainedAt: now,
          lastUsedAt: now,
        })
        .onConflictDoUpdate({
          target: disks.sessionId,
          set: {
            boxId: message.boxId,
            diskBytes: message.diskBytes,
            retainedAt: now,
            lastUsedAt: now,
          },
        })
        .run();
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
    const retained = durableDb(this.ctx.storage, tenantSchema)
      .select({ sessionId: tenantSchema.suspendedDisks.sessionId })
      .from(tenantSchema.suspendedDisks)
      .where(
        and(
          eq(tenantSchema.suspendedDisks.sessionId, session.session_id),
          eq(tenantSchema.suspendedDisks.boxId, message.boxId),
        ),
      )
      .get();
    if (session.state !== "Suspended" && (session.state !== "Stopping" || retained === undefined)) {
      return refused(
        `host ${hostId} evicted box ${message.boxId} while session ${message.sessionId} was ${session.state}`,
      );
    }
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      durableDb(this.ctx.storage, tenantSchema)
        .delete(tenantSchema.suspendedDisks)
        .where(eq(tenantSchema.suspendedDisks.sessionId, session.session_id))
        .run();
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
    const { pendingDiscards } = tenantSchema;
    if (message.type === "BoxGone") {
      this.forgetHeldBox(hostId, message.sessionId);
      this.releaseRoom(hostId, "PoolExhausted");
    }
    const discarded =
      message.type === "BoxGone" &&
      durableDb(this.ctx.storage, tenantSchema)
        .delete(pendingDiscards)
        .where(
          and(
            eq(pendingDiscards.sessionId, message.sessionId),
            eq(pendingDiscards.hostId, hostId),
            eq(pendingDiscards.boxId, message.boxId),
          ),
        )
        .returning({ sessionId: pendingDiscards.sessionId })
        .all().length > 0;
    if (discarded) await this.offerHeld(tenantId, [message.sessionId]);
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
      const db = durableDb(this.ctx.storage, tenantSchema);
      db.delete(turnCancels)
        .where(
          inArray(
            turnCancels.turnId,
            db
              .select({ turnId: turns.turnId })
              .from(turns)
              .where(and(eq(turns.sessionId, session.session_id), eq(turns.boxId, message.boxId))),
          ),
        )
        .run();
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

  private boxSnapshotRequests(sessionId: string, boxId: string): (typeof snapshotRequests.$inferSelect)[] {
    return durableDb(this.ctx.storage, tenantSchema)
      .select()
      .from(snapshotRequests)
      .where(and(eq(snapshotRequests.sessionId, sessionId), eq(snapshotRequests.boxId, boxId)))
      .all();
  }

  private async boxGone(tenantId: string, hostId: string, session: SessionRow): Promise<void> {
    const offered = this.latestTurn(session.session_id, "Offered");
    if (offered?.box_id === session.box_id && offered.offer_sent === 1 && this.boxUnborn(offered)) return;
    const requests = this.boxSnapshotRequests(session.session_id, session.box_id);
    const { turns } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const unasked = db
      .select({ turnId: turns.turnId })
      .from(turns)
      .where(
        and(
          eq(turns.sessionId, session.session_id),
          eq(turns.boxId, session.box_id),
          eq(turns.state, "Running"),
          notInArray(turns.turnId, db.select({ turnId: snapshotRequests.turnId }).from(snapshotRequests)),
        ),
      )
      .all();
    const now = Date.now();
    if (requests.length > 0 || unasked.length > 0) {
      const host = await this.hostName(tenantId, hostId);
      const detail = `host ${host} answered BoxGone for box ${session.box_id} while the session was ${session.state}, so the box and the work it held since the last snapshot are gone`;
      await this.snapshotsGone(tenantId, requests, detail, "Stopped", now);
      for (const { turnId } of unasked)
        await this.failTurn(tenantId, turnId, "BoxLost", `${detail}; send the turn again`, iso(now), "Stopped");
    }
    const current = this.sessionRow(session.session_id);
    if (current?.box_id !== session.box_id || current.host_id !== hostId || current.state === "Archived") return;
    const requeued = this.ctx.storage.transactionSync(() => {
      const reoffered = durableDb(this.ctx.storage, tenantSchema)
        .update(turns)
        .set({ offerSent: 0, unheldHeartbeats: 0 })
        .where(
          and(
            eq(turns.sessionId, session.session_id),
            eq(turns.hostId, hostId),
            eq(turns.boxId, session.box_id),
            eq(turns.state, "Offered"),
            eq(turns.offerSent, 1),
          ),
        )
        .returning({ turnId: turns.turnId })
        .all();
      durableDb(this.ctx.storage, {})
        .delete(tenantSchema.suspendedDisks)
        .where(
          and(
            eq(tenantSchema.suspendedDisks.sessionId, session.session_id),
            eq(tenantSchema.suspendedDisks.boxId, session.box_id),
          ),
        )
        .run();
      if (current.state !== "Stopped") this.setSessionState(session.session_id, "Stopped", now);
      return reoffered.length > 0;
    });
    if (requeued) await this.wakeDiskShort(tenantId, [current.box_disk_mib]);
    await this.evictionSettled(tenantId, session.session_id);
  }

  private async snapshotsGone(
    tenantId: string,
    requests: SnapshotRequestRow[],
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
    return (
      durableDb(this.ctx.storage, tenantSchema)
        .select({ turnId: turns.turnId })
        .from(turns)
        .where(and(eq(turns.sessionId, session.session_id), eq(turns.boxId, boxId), eq(turns.hostId, hostId)))
        .limit(1)
        .get() !== undefined
    );
  }

  private recordStopFailure(sessionId: string, reason: StopFailure["reason"], detail: string, failedAt: string): void {
    this.ctx.storage.transactionSync(() => {
      durableDb(this.ctx.storage, tenantSchema)
        .insert(tenantSchema.stopFailures)
        .values({ stopFailureId: newId(), sessionId, reason, detail, failedAt, createdAt: Date.now() })
        .run();
    });
  }

  private async returnToIdle(tenantId: string, sessionId: string): Promise<void> {
    const { sessionLifecycleDues, suspendedDisks } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    this.ctx.storage.transactionSync(() => {
      const retained = db
        .select({ sessionId: suspendedDisks.sessionId })
        .from(suspendedDisks)
        .where(eq(suspendedDisks.sessionId, sessionId))
        .get();
      this.setSessionState(sessionId, retained === undefined ? "Idle" : "Suspended", Date.now());
      db.delete(sessionLifecycleDues).where(eq(sessionLifecycleDues.sessionId, sessionId)).run();
    });
    await this.evictionSettled(tenantId, sessionId);
  }

  protected async readSession(tenantId: string, sessionId: string): Promise<Session | null> {
    return this.getSession(tenantId, sessionId, this.staleHosts());
  }

  protected readBulkSessions(tenantId: string, sessionIds: string[]): Session[] {
    const stale = this.staleHosts();
    const rows = selectSessionView(durableDb(this.ctx.storage, tenantSchema))
      .where(inJsonList(listedSession.sessionId, sessionIds))
      .all();
    const placed = new Map(rows.map((row) => [row.session_id, toSession(tenantId, row, stale)]));
    const found: Session[] = [];
    for (const sessionId of new Set(sessionIds)) {
      const session = placed.get(sessionId) ?? this.queuedRead(tenantId, sessionId)?.session;
      if (session !== undefined) found.push(session);
    }
    return found;
  }

  private getSession(tenantId: string, sessionId: string, stale: StaleHosts = NONE_STALE): Session | null {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const lookup = alias(sessions, "lookup");
    const id = db
      .select({ sessionId: lookup.sessionId })
      .from(lookup)
      .where(or(eq(lookup.sessionId, sessionId), and(eq(lookup.name, sessionId), ne(lookup.state, "Archived"))))
      .limit(1);
    const row = selectSessionView(db)
      .where(eq(listedSession.sessionId, query`(${id})`))
      .get();
    return row === undefined
      ? (this.queuedRead(tenantId, sessionId)?.session ?? null)
      : toSession(tenantId, row, stale);
  }

  protected listSessions(tenantId: string, filter: SessionFilter): TenantResult<"listSessions"> {
    const order = filter.order ?? "UpdatedDescending";
    const byName = order.startsWith("Name");
    const byCreated = order.startsWith("Created");
    const ascending = order.endsWith("Ascending");
    const { hostReports, sessionTags } = tenantSchema;
    const queuedStarts = alias(tenantSchema.queuedStarts, "q");
    const column = byName
      ? query<string>`coalesce(${listedSession.name}, '~')`
      : byCreated
        ? listedSession.createdAt
        : listedSession.updatedAt;
    const queuedColumn = byName ? query<string>`'~'` : byCreated ? queuedStarts.createdAt : queuedStarts.updatedAt;
    const orderBy = ascending ? asc : desc;
    const cursor =
      filter.after === undefined ? null : (byName ? /^([a-z]+ [a-z]+|~):(.+)$/ : /^(\d+):(.+)$/).exec(filter.after);
    if (filter.after !== undefined && (cursor?.[1] === undefined || cursor[2] === undefined)) {
      return { sessions: null, nextCursor: null, total: null };
    }
    const cursorKey = cursor === null ? null : byName ? cursor[1] : Number(cursor[1]);
    const seek = ascending ? gt : lt;
    const placedSeek =
      cursor === null
        ? undefined
        : seek(query`(${column}, ${listedSession.sessionId})`, query`(${cursorKey}, ${cursor[2]})`);
    const queuedSeek =
      cursor === null
        ? undefined
        : seek(query`(${queuedColumn}, ${queuedStarts.sessionId})`, query`(${cursorKey}, ${cursor[2]})`);

    const db = durableDb(this.ctx.storage, tenantSchema);
    const state = filter.state;
    const host = filter.hostId;
    const lastTurn = filter.lastTurnBefore;
    const tags = JSON.stringify(filter.tags ?? []);
    const trigger = filter.triggerId;
    const persona = filter.personaId;
    const startedAfter = filter.startedAfter;
    const startedBefore = filter.startedBefore;
    const title = filter.title?.toLowerCase();
    const harness = filter.harness;
    const search = filter.search?.toLowerCase();
    const staleHost = db
      .select({ hostId: hostReports.hostId })
      .from(hostReports)
      .where(and(eq(hostReports.hostId, listedSession.hostId), eq(hostReports.present, 0)));
    const stateFilter =
      state === undefined
        ? undefined
        : state === "Unknown"
          ? and(inArray(listedSession.state, UNKNOWN_SESSION_STATES), exists(staleHost))
          : and(
              eq(listedSession.state, state),
              UNKNOWN_SESSION_STATES.includes(state) ? notExists(staleHost) : undefined,
            );
    const wanted = query`json_each(${tags}) as wanted`;
    const wantedTag = query<string>`wanted.value`;
    const tagged = [...new Set(filter.tags)].map((tag) =>
      inArray(
        listedSession.sessionId,
        db.select({ sessionId: sessionTags.sessionId }).from(sessionTags).where(eq(sessionTags.tag, tag)),
      ),
    );
    const matchesText = (text: string): SQL => query`(instr(lower(coalesce(${listedSession.name}, '')), ${text}) > 0
      or instr(lower(coalesce(${listedIssue.title}, '')), ${text}) > 0)`;
    const placedWhere = and(
      stateFilter,
      host === undefined ? undefined : eq(listedSession.hostId, host),
      lastTurn === undefined ? undefined : lte(listedTurn.updatedAt, lastTurn),
      ...tagged,
      notExists(
        db
          .select({ sessionId: tenantSchema.configurationPrebuilds.sessionId })
          .from(tenantSchema.configurationPrebuilds)
          .where(eq(tenantSchema.configurationPrebuilds.sessionId, listedSession.sessionId)),
      ),
      trigger === undefined ? undefined : eq(listedTrigger.triggerId, trigger),
      persona === undefined ? undefined : eq(listedSession.personaId, persona),
      startedAfter === undefined ? undefined : gte(listedSession.createdAt, startedAfter),
      startedBefore === undefined ? undefined : lte(listedSession.createdAt, startedBefore),
      title === undefined ? undefined : matchesText(title),
      harness === undefined ? undefined : eq(listedSession.harness, harness),
      search === undefined ? undefined : matchesText(search),
    );
    const filterJoins = <Select extends SQLiteSelect>(select: Select): Select => {
      if (lastTurn !== undefined) select.innerJoin(listedTurn, sessionLatestTurn(db));
      if (title !== undefined || search !== undefined)
        select.leftJoin(listedIssue, eq(listedIssue.sessionId, listedSession.sessionId));
      if (trigger !== undefined) select.innerJoin(listedTrigger, eq(listedTrigger.sessionId, listedSession.sessionId));
      return select;
    };
    const includeQueued = host === undefined && (state === undefined || state === "Queued");
    const queuedTags = db
      .select({ value: query<string>`value` })
      .from(query`json_each(${queuedStarts.input}, '$.tags')`);
    const queuedTitle = query<string>`lower(coalesce(json_extract(${queuedStarts.input}, '$.issue.title'), ''))`;
    const queuedWhere = and(
      lastTurn === undefined ? undefined : lte(queuedStarts.updatedAt, lastTurn),
      notExists(db.select({ tag: wantedTag }).from(wanted).where(notInArray(wantedTag, queuedTags))),
      trigger === undefined
        ? undefined
        : eq(query`json_extract(${queuedStarts.input}, '$.input.startedBy.triggerId')`, trigger),
      persona === undefined
        ? undefined
        : eq(query`json_extract(${queuedStarts.input}, '$.input.start.personaId')`, persona),
      startedAfter === undefined ? undefined : gte(queuedStarts.createdAt, startedAfter),
      startedBefore === undefined ? undefined : lte(queuedStarts.createdAt, startedBefore),
      title === undefined ? undefined : query`instr(${queuedTitle}, ${title}) > 0`,
      harness === undefined ? undefined : eq(query`json_extract(${queuedStarts.input}, '$.input.harness')`, harness),
      search === undefined ? undefined : query`instr(${queuedTitle}, ${search}) > 0`,
    );

    const stale = this.staleHosts();
    const placedIds = filterJoins(
      db
        .select({ sessionId: listedSession.sessionId })
        .from(listedSession)
        .where(and(placedWhere, placedSeek))
        .orderBy(orderBy(column), orderBy(listedSession.sessionId))
        .limit(filter.limit + 1)
        .$dynamic(),
    )
      .all()
      .map(({ sessionId }) => sessionId);
    const placed = selectSessionView(db)
      .where(inJsonList(listedSession.sessionId, placedIds))
      .all()
      .map((row) => toSession(tenantId, row, stale));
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
            return queued.session;
          })
      : [];
    const placedCount = filterJoins(db.select({ total: count() }).from(listedSession).where(placedWhere).$dynamic());
    const queuedCount = db.select({ total: count() }).from(queuedStarts).where(queuedWhere);
    const counted = db
      .select({ total: query<number>`${placedCount} + ${includeQueued ? queuedCount : 0}` })
      .from(singleRow)
      .get();
    if (counted === undefined) throw new Error("session count query returned no result");
    const { total } = counted;

    const key = (session: Session): string | number =>
      byName ? (session.name ?? "~") : byCreated ? session.createdAt : session.updatedAt;
    const page = [...placed, ...queued].sort((a, b) => {
      const left = key(a);
      const right = key(b);
      const comparison = left === right ? (a.sessionId < b.sessionId ? -1 : 1) : left < right ? -1 : 1;
      return ascending ? comparison : -comparison;
    });
    const rows = page.slice(0, filter.limit);
    const boundary = rows.at(-1);
    const nextCursor =
      page.length > filter.limit && boundary !== undefined ? `${key(boundary)}:${boundary.sessionId}` : null;
    return { sessions: rows.map((row) => SessionSummarySchema.parse(row)), nextCursor, total };
  }

  protected startTags(_startedBy: SessionStartedBy, tags: string[]): string[] {
    return tags;
  }

  private writeTags(sessionIds: string[], tags: string[]): void {
    const { sessionTags } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    db.delete(sessionTags).where(inJsonList(sessionTags.sessionId, sessionIds)).run();
    db.insert(sessionTags)
      .select(
        db
          .select({ sessionId: query<string>`ids.value`.as("session_id"), tag: query<string>`tags.value`.as("tag") })
          .from(query`json_each(${JSON.stringify(sessionIds)}) as ids`)
          .crossJoin(query`json_each(${JSON.stringify(tags)}) as tags`)
          .where(query`true`),
      )
      .onConflictDoNothing()
      .run();
  }

  private replaceTags(sessionIds: string[], tags: string[], now: number): void {
    this.writeTags(sessionIds, tags);
    const { sessions } = tenantSchema;
    durableDb(this.ctx.storage, tenantSchema)
      .update(sessions)
      .set({ updatedAt: now })
      .where(inJsonList(sessions.sessionId, sessionIds))
      .run();
  }

  private tagSession(tenantId: string, sessionId: string, tags: string[], now: number): Session {
    this.ctx.storage.transactionSync(() => this.replaceTags([sessionId], tags, now));
    return this.presentSession(tenantId, sessionId);
  }

  protected setBulkSessionTags({
    tenantId,
    sessionIds,
    tags,
    now,
  }: TenantInput<"setBulkSessionTags">): TenantResult<"setBulkSessionTags"> {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const ids = [...new Set(sessionIds)];
    return this.ctx.storage.transactionSync(() => {
      const selected = db
        .select({ sessionId: sessions.sessionId, state: sessions.state })
        .from(sessions)
        .where(inJsonList(sessions.sessionId, ids))
        .all();
      const states = new Map(selected.map(({ sessionId, state }) => [sessionId, state]));
      const editable = selected.filter(({ state }) => state !== "Archived").map(({ sessionId }) => sessionId);
      if (editable.length > 0) this.replaceTags(editable, tags, now);
      return {
        results: ids.map((sessionId) => {
          const state = states.get(sessionId);
          if (state === undefined) return { sessionId, tagged: { kind: "NotFound" } };
          if (state === "Archived") return { sessionId, tagged: { kind: "Archived" } };
          return { sessionId, tagged: { kind: "Tagged", session: this.presentSession(tenantId, sessionId) } };
        }),
      };
    });
  }

  protected patchSessionTags(tenantId: string, sessionId: string, patch: SessionTagsPatch, now: number): PatchTags {
    if (this.sessionRow(sessionId) === null) return { kind: "NotFound" };
    const removed = new Set(patch.remove ?? []);
    const { sessionTags } = tenantSchema;
    const kept = durableDb(this.ctx.storage, tenantSchema)
      .select({ tag: sessionTags.tag })
      .from(sessionTags)
      .where(eq(sessionTags.sessionId, sessionId))
      .all()
      .map((row) => row.tag)
      .filter((tag) => !removed.has(tag));
    const tags = [...new Set([...kept, ...(patch.add ?? [])])].sort();
    if (tags.length > SESSION_TAG_LIMIT) return { kind: "TagsOverLimit", tagCount: tags.length };
    return { kind: "Tagged", session: this.tagSession(tenantId, sessionId, tags, now) };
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
    if (this.sessionRow(sessionId) === null) {
      const queued = this.queuedRead(tenantId, sessionId);
      if (queued === null) return { turns: null, nextCursor: null };
      const listed = queued.turns.filter(
        (turn) => (state === undefined || turn.state === state) && textMatches(search, turn.prompt),
      );
      const { items, nextCursor } = pageItems(listed, { order, limit, after }, (turn) => ({
        id: turn.turnId,
        key: turn[field],
      }));
      return { turns: items.map(turnSummary), nextCursor };
    }
    const stale = this.staleHosts();
    const onStale = inJsonList(turns.hostId, [...stale.keys()]);
    const inState =
      state === undefined
        ? undefined
        : state === "Unknown"
          ? and(inArray(turns.state, IN_FLIGHT), onStale)
          : IN_FLIGHT.includes(state)
            ? and(eq(turns.state, state), not(onStale))
            : eq(turns.state, state);
    const page = keyset(order, turns[field], turns.turnId, after);
    const rows = this.selectTurns()
      .where(and(eq(turns.sessionId, sessionId), searched(search, turns.prompt), inState, page.where))
      .orderBy(...page.orderBy)
      .limit(limit + 1)
      .all();
    const counted = await Promise.all(
      rows.map(async (row) => ({ ...row, line_count: await this.lineCount(tenantId, row) })),
    );
    const { items, nextCursor } = pageOf(
      counted,
      limit,
      order,
      (row) => ({ id: row.turn_id, key: field === "createdAt" ? row.created_at : row.updated_at }),
      (row) => turnSummary(toTurn(tenantId, row, this.turnImage(row.turn_id), stale)),
    );
    return { turns: items, nextCursor };
  }

  private turnRows(sessionId: string): TurnRow[] {
    return this.selectTurns()
      .where(eq(turns.sessionId, sessionId))
      .orderBy(asc(turns.createdAt), asc(turns.turnId))
      .all();
  }

  protected async readTurn(tenantId: string, turnId: string): Promise<Turn | null> {
    const row = this.turnRow(turnId);
    if (row === null) return this.queuedTurn(tenantId, turnId);
    const read = { ...row, line_count: await this.lineCount(tenantId, row) };
    return toTurn(tenantId, read, this.turnImage(turnId), this.staleHosts());
  }

  private presentTurn(tenantId: string, turnId: string): Turn {
    const turn = this.getTurn(tenantId, turnId);
    if (turn === null) throw new Error(`turn ${turnId} vanished while it was read back`);
    return turn;
  }

  private getTurn(tenantId: string, turnId: string, stale: StaleHosts = NONE_STALE): Turn | null {
    const row = this.turnRow(turnId);
    return row === null ? null : toTurn(tenantId, row, this.turnImage(turnId), stale);
  }

  private staleHosts(): StaleHosts {
    const { hostReports } = tenantSchema;
    const rows = durableDb(this.ctx.storage, tenantSchema)
      .select({ hostId: hostReports.hostId, heardAt: hostReports.heardAt })
      .from(hostReports)
      .where(eq(hostReports.present, 0))
      .all();
    return new Map(rows.map((row) => [row.hostId, row.heardAt]));
  }

  private turnImage(turnId: string): TurnImage | null {
    const { turnFullImages, turnLayeredImages } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const row = db
      .select({
        kind: boundValue<string>("kind", "Full"),
        digest: turnFullImages.guestImageDigest,
        harness_layer_digest: query<string | null>`null`,
      })
      .from(turnFullImages)
      .where(eq(turnFullImages.turnId, turnId))
      .unionAll(
        db
          .select({
            kind: boundValue<string>("kind", "Layered"),
            digest: turnLayeredImages.baseImageDigest,
            harness_layer_digest: turnLayeredImages.harnessLayerDigest,
          })
          .from(turnLayeredImages)
          .where(eq(turnLayeredImages.turnId, turnId)),
      )
      .limit(1)
      .get();
    return row === undefined ? null : toTurnImage(row);
  }

  private recordImage(turnId: string, image: BootImage, now: number): void {
    const { turnFullImages, turnLayeredImages } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    this.ctx.storage.transactionSync(() => {
      db.delete(turnFullImages).where(eq(turnFullImages.turnId, turnId)).run();
      db.delete(turnLayeredImages).where(eq(turnLayeredImages.turnId, turnId)).run();
      if (image.kind === "Full") {
        db.insert(turnFullImages).values({ turnId, guestImageDigest: image.imageDigest, createdAt: now }).run();
        return;
      }
      db.insert(turnLayeredImages)
        .values({
          turnId,
          baseImageDigest: image.base.imageDigest,
          harnessLayerDigest: image.layer.layer.layerDigest,
          createdAt: now,
        })
        .run();
    });
  }

  protected async getTurnFailure(tenantId: string, turnId: string): Promise<TurnFailure | null> {
    const { turnFailures } = tenantSchema;
    const row = durableDb(this.ctx.storage, tenantSchema)
      .select()
      .from(turnFailures)
      .where(eq(turnFailures.turnId, turnId))
      .get();
    if (row === undefined) return null;
    const resendAt = pendingResend(this.ctx.storage, turnId);
    return TurnFailureSchema.parse({
      ...row,
      tenantId,
      detail: turnFailureDetail(row.detail),
      ...(resendAt === undefined ? {} : { resendAt }),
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
    if (this.sessionRow(sessionId) === null) return { failures: null, nextCursor: null };
    const { stopFailures } = tenantSchema;
    const field = orderedBy(order, CREATED_ORDER);
    const page = keyset(order, stopFailures[field], stopFailures.stopFailureId, after);
    const rows = durableDb(this.ctx.storage, tenantSchema)
      .select()
      .from(stopFailures)
      .where(
        and(
          eq(stopFailures.sessionId, sessionId),
          searched(search, stopFailures.detail),
          reason === undefined ? undefined : eq(stopFailures.reason, reason),
          page.where,
        ),
      )
      .orderBy(...page.orderBy)
      .limit(limit + 1)
      .all();
    const { items, nextCursor } = pageOf(
      rows,
      limit,
      order,
      (row) => ({ id: row.stopFailureId, key: row[field] }),
      (row) => StopFailureSchema.parse({ ...row, tenantId }),
    );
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
    if (this.sessionRow(sessionId) === null) return { snapshots: null, nextCursor: null };
    const outcomes = this.selectSnapshotOutcomes("sessionId", sessionId).as("outcomes");
    const field = orderedBy(order, TIMESTAMP_ORDER);
    const page = keyset(order, outcomes[field], outcomes.snapshotId, after);
    const rows = durableDb(this.ctx.storage, tenantSchema)
      .select()
      .from(outcomes)
      .where(
        and(
          searched(search, outcomes.snapshotId, outcomes.turnId),
          turnId === undefined ? undefined : eq(outcomes.turnId, turnId),
          page.where,
        ),
      )
      .orderBy(...page.orderBy)
      .limit(limit + 1)
      .all();
    const { items, nextCursor } = pageOf(
      rows,
      limit,
      order,
      (row) => ({ id: row.snapshotId, key: row[field] }),
      (row) => toSnapshot(tenantId, row),
    );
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
    if (this.sessionRow(sessionId) === null) return { handovers: null, nextCursor: null };
    const { credentialHandovers, turns } = tenantSchema;
    const field = orderedBy(order, CREATED_ORDER);
    const page = keyset(order, credentialHandovers[field], credentialHandovers.credentialHandoverId, after);
    const rows = durableDb(this.ctx.storage, tenantSchema)
      .select({ ...getTableColumns(credentialHandovers), sessionId: turns.sessionId, boxId: turns.boxId })
      .from(credentialHandovers)
      .innerJoin(turns, eq(turns.turnId, credentialHandovers.turnId))
      .where(
        and(
          eq(turns.sessionId, sessionId),
          searched(search, credentialHandovers.variableNames),
          turnId === undefined ? undefined : eq(credentialHandovers.turnId, turnId),
          page.where,
        ),
      )
      .orderBy(...page.orderBy)
      .limit(limit + 1)
      .all();
    const { items, nextCursor } = pageOf(
      rows,
      limit,
      order,
      (row) => ({ id: row.credentialHandoverId, key: row[field] }),
      (row) => CredentialHandoverSchema.parse({ ...row, tenantId, variableNames: JSON.parse(row.variableNames) }),
    );
    return { handovers: items, nextCursor };
  }

  protected getSnapshot(tenantId: string, snapshotId: string): Snapshot | null {
    const row = this.selectSnapshotOutcomes("snapshotId", snapshotId).get();
    return row === undefined ? null : toSnapshot(tenantId, row);
  }

  private selectSnapshotOutcomes(column: "sessionId" | "snapshotId", id: string) {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const stored = {
      ...snapshotDownloadColumns,
      sessionId: snapshotTable.sessionId,
      boxId: snapshotTable.boxId,
      turnId: snapshotTable.turnId,
      sizeBytes: query<number | null>`${snapshotTable.sizeBytes}`.as("size_bytes"),
      reason: query<string | null>`null`.as("reason"),
      detail: query<string | null>`null`.as("detail"),
      failedAt: query<string | null>`null`.as("failed_at"),
      createdAt: snapshotTable.createdAt,
      updatedAt: snapshotTable.updatedAt,
    };
    return db
      .select(stored)
      .from(snapshotTable)
      .where(eq(snapshotTable[column], id))
      .unionAll(
        db
          .select({
            snapshotId: snapshotFailures.snapshotId,
            snapshotSeq: snapshotFailures.snapshotSeq,
            storageKey: snapshotFailures.storageKey,
            sessionId: snapshotFailures.sessionId,
            boxId: snapshotFailures.boxId,
            turnId: snapshotFailures.turnId,
            sizeBytes: query<null>`null`,
            reason: snapshotFailures.reason,
            detail: snapshotFailures.detail,
            failedAt: snapshotFailures.failedAt,
            createdAt: snapshotFailures.createdAt,
            updatedAt: snapshotFailures.createdAt,
          })
          .from(snapshotFailures)
          .where(eq(snapshotFailures[column], id)),
      );
  }

  protected async transcriptCursor(
    tenantId: string,
    sessionId: string,
    after: number,
    turnId: string | null,
  ): Promise<TranscriptCursor | null> {
    const session = this.sessionRow(sessionId);
    if (session === null) return null;
    const turns = this.turnRows(sessionId);
    const index = turnId === null ? -1 : turns.findIndex((turn) => turn.turn_id === turnId);
    const read = turnId === null ? turns : turns.slice(index, index + 1);
    const running = read.find((turn) => turn.state === "Running");
    const tail = running === undefined ? null : await this.runningTail(tenantId, running);
    const before = turns.slice(0, Math.max(index, 0)).reduce((lines, turn) => lines + turn.line_count, 0);
    const ended = turnId === null ? session.last_line_seq : before + (read[0]?.line_count ?? 0);
    const start = Math.max(after, before);
    const known = {
      sessionState: SessionStateSchema.parse(session.state),
      harness: HarnessSchema.parse(session.harness),
      start,
      lastLineSeq: tail?.last ?? ended,
      inFlight: read.some((turn) => IN_FLIGHT.includes(turn.state)),
    };
    const chunk =
      read.length === 0 || start >= known.lastLineSeq
        ? null
        : await firstChunkAfter(this.env.STORE, transcriptPrefix(tenantId, sessionId), start);
    if (chunk !== null && (turnId === null || chunk.turnId === turnId))
      return { ...known, kind: "Chunk", storageKey: chunk.storageKey, range: { offset: 0, length: chunk.size } };
    return { ...known, kind: "Lines" };
  }

  protected async prepareOffer(
    tenantId: string,
    turnId: string,
    hostId: string,
    boxId: string,
    now: number,
  ): Promise<PreparedOffer> {
    const pending = (turn: TurnRow | null): turn is TurnRow =>
      turn?.state === "Offered" && turn.host_id === hostId && turn.box_id === boxId && turn.offer_sent === 1;
    const turn = this.turnRow(turnId);
    if (!pending(turn)) return { kind: "Withdrawn" };
    return this.preparePending(tenantId, turn, hostId, now).catch((error: unknown) => {
      if (!storageFailed(error)) throw error;
      if (pending(this.turnRow(turnId))) {
        const detail = `object storage failed while the control plane prepared the turn's offer: ${error.message}; send the turn again`;
        this.ctx.waitUntil(
          reportingRows(this.env, tenantId, { operation: "failTurn" }, () =>
            this.failTurn(tenantId, turnId, "StorageFailed", detail, iso(now)),
          ),
        );
      }
      return { kind: "Withdrawn" };
    });
  }

  private async preparePending(tenantId: string, turn: TurnRow, hostId: string, now: number): Promise<PreparedOffer> {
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
      await this.failTurn(tenantId, turnId, "CredentialRefused", detail, iso(now));
      return { kind: "Withdrawn" };
    }
    const uses =
      build === null ? sessionConnectorUses(this.ctx.storage, session.session_id).filter((use) => use.usable) : [];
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
      await this.failTurn(
        tenantId,
        turnId,
        "CredentialRefused",
        `${union.detail} Update the persona's secret sets, then send the turn again`,
        iso(now),
      );
      return { kind: "Withdrawn" };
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
      await this.failTurn(tenantId, turnId, "CredentialExpired", `${refused.detail}; ${refused.fix}`, iso(now));
      return { kind: "Withdrawn" };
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
      await this.failTurn(tenantId, turnId, "CredentialRefused", `${refused.detail}; ${refused.fix}`, iso(now));
      return { kind: "Withdrawn" };
    }
    const settings = settingsOf(this.env);
    const plain = await this.guestImage(
      tenantId,
      session,
      bootVersion,
      hostId,
      settings.turnOfferTtlSeconds,
      settings.turnImageFetchBudgetSeconds,
      now,
    );
    if (plain.kind === "NotReleased") {
      await this.failTurn(tenantId, turnId, "ImageNotReleased", plain.detail, iso(now));
      return { kind: "Withdrawn" };
    }
    const boot = boots ? await this.chooseBoot(tenantId, session, build !== null, plain.host) : null;
    if (boot?.kind === "BaseImageGone") {
      this.ctx.storage.transactionSync(() =>
        this.setPrebuildConfigurationFailing(boot.prebuildConfigurationId, "BaseImageGone", boot.detail, now),
      );
      await this.failTurn(tenantId, turnId, "BaseImageGone", boot.detail, iso(now));
      return { kind: "Withdrawn" };
    }
    if (build !== null && build.base === null) {
      const detail = `prebuild ${build.prebuildId} was keyed on a base image the tenant no longer keeps, so its setup turn cannot boot it; set the configuration Active to build on the current base image`;
      await this.failTurn(tenantId, turnId, "BaseImageGone", detail, iso(now));
      return { kind: "Withdrawn" };
    }
    const base = boot?.kind === "Layer" ? boot.layer.base : (build?.base ?? null);
    const guest =
      base === null
        ? plain
        : await this.guestImage(
            tenantId,
            session,
            bootVersion,
            hostId,
            settings.turnOfferTtlSeconds,
            settings.turnImageFetchBudgetSeconds,
            now,
            base,
          );
    if (guest.kind === "NotReleased") {
      await this.failTurn(tenantId, turnId, "ImageNotReleased", guest.detail, iso(now));
      return { kind: "Withdrawn" };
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
      await this.failTurn(
        tenantId,
        turnId,
        "RepositoryTokenRefused",
        detail,
        iso(now),
        "Idle",
        undefined,
        minted.kind !== "Refused",
      );
      return { kind: "Withdrawn" };
    }
    const credential = repositoryCredential(dispatch.variables, minted);
    if (credential.kind === "Refused") {
      await this.failTurn(
        tenantId,
        turnId,
        "RepositoryTokenRefused",
        credential.detail,
        iso(now),
        "Idle",
        undefined,
        credential.nonTransient,
      );
      return { kind: "Withdrawn" };
    }
    const { source } = credential;
    const owners =
      build === null && target !== null && minted.kind === "Minted"
        ? await this.ownerTokens(tenantId, target, now)
        : null;
    if (owners !== null && !owners.ok) {
      await this.failTurn(
        tenantId,
        turnId,
        "RepositoryTokenRefused",
        `${owners.detail}; send the turn again once GitHub answers, and check https://www.githubstatus.com if it keeps failing`,
        iso(now),
        "Idle",
        undefined,
        false,
      );
      return { kind: "Withdrawn" };
    }
    const repositoryVariables =
      owners === null || target === null
        ? credential.variables
        : withOwnerTokens(credential.variables, owners.value, target);
    const variables = [...repositoryVariables, ...recallVariables].filter(({ name }) => name !== "TUMPEL_SESSION_ID");
    const spine = durableDb(this.ctx.storage, tenantSchema)
      .select({ spineItem: tenantSchema.sessionSpineItems.spineItem })
      .from(tenantSchema.sessionSpineItems)
      .where(eq(tenantSchema.sessionSpineItems.sessionId, session.session_id))
      .get();
    if (spine !== undefined) variables.push({ name: "RECALL_SPINE_ITEM", value: spine.spineItem, secret: false });
    variables.push({ name: "TUMPEL_SESSION_ID", value: session.session_id, secret: false });
    if (tumpelMcp) variables.push({ name: "TUMPEL_ENDPOINT", value: session.endpoint, secret: false });
    if (recall !== undefined) {
      const hostName = guest.host.name.trim();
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
      await this.failTurn(
        tenantId,
        turnId,
        "RepositoryTokenRefused",
        identity.detail,
        iso(now),
        "Idle",
        undefined,
        identity.nonTransient,
      );
      return { kind: "Withdrawn" };
    }
    const handover = {
      credentialHandoverId: newId(),
      turnId,
      hostId,
      variableNames: variables.map((variable) => variable.name),
      createdAt: now,
    };
    this.ctx.storage.transactionSync(() => {
      const db = durableDb(this.ctx.storage, tenantSchema);
      db.insert(tenantSchema.credentialHandovers)
        .values({
          ...handover,
          variableNames: JSON.stringify(handover.variableNames),
          repositoryCredentialSource: source,
        })
        .run();
      if (harnessHolder === undefined) return;
      db.insert(tenantSchema.credentialHandoverHolders)
        .values({
          credentialHandoverId: handover.credentialHandoverId,
          secretSetId: harnessHolder.set.secretSetId,
          memberName: harnessHolder.row.name,
          memberUpdatedAt: harnessHolder.row.updated_at,
          memberRevision: harnessHolder.row.revision,
        })
        .run();
    });
    const stored = durableDb(this.ctx.storage, tenantSchema)
      .select(snapshotDownloadColumns)
      .from(snapshotTable)
      .where(eq(snapshotTable.sessionId, session.session_id))
      .orderBy(desc(snapshotTable.snapshotSeq))
      .limit(1)
      .all();
    this.recordImage(turnId, guest.image, now);
    if (boot !== null) this.offerBoot(session.session_id, turnId, guest.harnessVersion, boot);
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
    const files = build === null ? await this.personaFiles(tenantId, session.persona_id, credentialSeconds, now) : [];
    const inbox =
      build === null ? await this.steerInbox(tenantId, session, turnId, files, turnKey, credentialSeconds, now) : null;
    const personaFiles = inbox === null ? files : inbox.personaFiles;
    if (inbox !== null) connectors.push(inbox.connector);
    return {
      kind: "Ready",
      harnessVersion: guest.harnessVersion,
      credential: {
        credentialHandoverId: handover.credentialHandoverId,
        ...(harnessHolder === undefined ? {} : { secretSetId: harnessHolder.set.secretSetId }),
        expiresAt: iso(now + credentialSeconds * 1000),
        variables,
        arguments: dispatch.arguments,
        connectors,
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

  protected async layerHostIds(tenantId: string): Promise<Set<string>> {
    const hostIds = new Set<string>();
    for (const report of this.listHostUsage(tenantId)) {
      if (report.channelProtocol < PREBUILD_CHANNEL_PROTOCOL) continue;
      if (await takesPrebuildGuest(this.env.DB, report.hostId)) hostIds.add(report.hostId);
    }
    return hostIds;
  }

  private async chooseBoot(
    tenantId: string,
    session: SessionRow,
    buildsPrebuild: boolean,
    host: HostEntry,
  ): Promise<BootDecision> {
    const { prebuildConfigurations, configurationPrebuilds, configurationPrebuildLayers, prebuildBaseImages } =
      tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const optedOut =
      db
        .select({ sessionId: tenantSchema.sessionPrebuildOptOuts.sessionId })
        .from(tenantSchema.sessionPrebuildOptOuts)
        .where(eq(tenantSchema.sessionPrebuildOptOuts.sessionId, session.session_id))
        .get() !== undefined;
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
              prebuildId: configurationPrebuilds.prebuildId,
              keyInputDigest: configurationPrebuilds.inputDigest,
              baseDigest: configurationPrebuilds.guestImageDigest,
              layerDigest: configurationPrebuildLayers.layerDigest,
              storageKey: configurationPrebuildLayers.storageKey,
              kernelDigest: prebuildBaseImages.kernelDigest,
              manifestDigest: prebuildBaseImages.manifestDigest,
            })
            .from(configurationPrebuilds)
            .innerJoin(
              configurationPrebuildLayers,
              eq(configurationPrebuildLayers.prebuildId, configurationPrebuilds.prebuildId),
            )
            .leftJoin(prebuildBaseImages, eq(prebuildBaseImages.imageDigest, configurationPrebuilds.guestImageDigest))
            .where(
              and(
                eq(configurationPrebuilds.prebuildConfigurationId, config.prebuildConfigurationId),
                eq(configurationPrebuilds.state, "Done"),
              ),
            )
            .orderBy(desc(configurationPrebuilds.createdAt))
            .limit(1)
            .get();
    const amd64 = host.architecture === PREBUILD_ARCHITECTURE;
    const choice = bootChoice({
      optedOut,
      buildsPrebuild,
      state: config === undefined ? null : PrebuildConfigurationStateSchema.parse(config.state),
      newest: newest === undefined ? null : { baseKept: newest.kernelDigest !== null },
      hostArchitecture: host.architecture,
      hostTakesLayers: newest !== undefined && amd64 && (await this.layerHostIds(tenantId)).has(host.hostId),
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
    if (choice.kind === "BaseImageGone" || newest.kernelDigest === null || newest.manifestDigest === null) {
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
        base: {
          architecture: PREBUILD_ARCHITECTURE,
          imageDigest: newest.baseDigest,
          kernelDigest: newest.kernelDigest,
          manifestDigest: newest.manifestDigest,
        },
      },
    };
  }

  private offerBoot(sessionId: string, turnId: string, harnessVersion: string, boot: OfferedBoot): void {
    const { sessions, sessionPrebuildOffers } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const offered = { turnId, choice: JSON.stringify(boot) };
    db.update(sessions).set({ harnessVersion }).where(eq(sessions.sessionId, sessionId)).run();
    db.insert(sessionPrebuildOffers)
      .values({ sessionId, ...offered })
      .onConflictDoUpdate({ target: sessionPrebuildOffers.sessionId, set: offered })
      .run();
  }

  private recordBoot({ session_id: sessionId, turn_id: turnId }: TurnRow, retainedDisk: boolean, now: number): void {
    const { sessionPrebuildOffers, sessionPrebuildBoots, sessionPrebuildAbsences } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const offered = db
      .delete(sessionPrebuildOffers)
      .where(and(eq(sessionPrebuildOffers.sessionId, sessionId), eq(sessionPrebuildOffers.turnId, turnId)))
      .returning({ choice: sessionPrebuildOffers.choice })
      .get();
    if (offered === undefined || retainedDisk) return;
    const boot: OfferedBoot = JSON.parse(offered.choice);
    db.delete(sessionPrebuildBoots).where(eq(sessionPrebuildBoots.sessionId, sessionId)).run();
    db.delete(sessionPrebuildAbsences).where(eq(sessionPrebuildAbsences.sessionId, sessionId)).run();
    if (boot.kind === "Layer") {
      const { prebuildId, layerDigest, keyInputDigest } = boot.layer;
      db.insert(sessionPrebuildBoots).values({ sessionId, prebuildId, layerDigest, keyInputDigest }).run();
      return;
    }
    db.insert(sessionPrebuildAbsences)
      .values({ sessionId, reason: boot.reason, detail: boot.detail, createdAt: now })
      .run();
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
  ): Promise<HostReply | null> {
    if (message.type === "RestoreChunks") return this.restoreChunks(tenantId, message);
    if ((message.type === "TurnComplete" || message.type === "TurnFailed") && message.credentialFile !== undefined) {
      const offered = this.offeredTurn(hostId, message);
      if (offered.type === "Refused") return offered;
      await this.storeCredentialFile(offered.session, message.turnId, hostId, message.credentialFile);
    }
    if (message.type === "TurnRepositoryCloneFailed") return this.cloneFailed(tenantId, hostId, message);
    if (message.type === "TurnFailed") return this.turnFailed(tenantId, hostId, message);
    if (message.type === "TurnClaim") return this.turnClaim(hostId, message);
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
    if (message.type === "TurnComplete") await this.cancelConfirmed(tenantId, offered.turn);
    await this.turnEvent(tenantId, offered, message);
    return null;
  }

  private async cancelConfirmed(tenantId: string, turn: TurnRow): Promise<void> {
    const confirmed = durableDb(this.ctx.storage, tenantSchema)
      .delete(turnCancels)
      .where(eq(turnCancels.turnId, turn.turn_id))
      .returning({ turnId: turnCancels.turnId })
      .get();
    if (confirmed === undefined || turn.state !== "Failed" || turn.reason !== "Evicted") return;
    const session = this.sessionRow(turn.session_id);
    if (session?.state !== "Stopping" || session.box_id !== turn.box_id) return;
    await this.requestSnapshot(tenantId, session, turn);
  }

  private evictionCancelPending(session: Pick<SessionRow, "session_id" | "box_id">): boolean {
    const { turnFailures } = tenantSchema;
    return (
      durableDb(this.ctx.storage, tenantSchema)
        .select({ turnId: turnCancels.turnId })
        .from(turnCancels)
        .innerJoin(turns, eq(turns.turnId, turnCancels.turnId))
        .innerJoin(turnFailures, eq(turnFailures.turnId, turnCancels.turnId))
        .where(
          and(
            eq(turns.sessionId, session.session_id),
            eq(turns.boxId, session.box_id),
            eq(turnFailures.reason, "Evicted"),
          ),
        )
        .get() !== undefined
    );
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
    if (turn.state === "Failed" && turn.reason === "RepositoryCloneFailed") return discard;
    if (!IN_FLIGHT.includes(turn.state)) return null;
    const detail = this.cloneFailureDetail(session, message.detail);
    await this.failTurn(tenantId, turn.turn_id, "RepositoryCloneFailed", detail, message.failedAt, "Failed");
    return discard;
  }

  private async turnFailed(tenantId: string, hostId: string, message: TurnFailed): Promise<HostReply | null> {
    const offered = this.offeredTurn(hostId, message);
    if (offered.type === "Refused") return offered;
    const { turn, session } = offered;

    const db = durableDb(this.ctx.storage, tenantSchema);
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
      message.reason === "HostUpdating" && turn.state === "Running" && (await this.lineCount(tenantId, turn)) === 0;
    if (handedOver || (message.reason === "NotClaimed" && IN_FLIGHT.includes(turn.state))) {
      db.update(turns)
        .set({ state: "Offered", offerSent: 1, unheldHeartbeats: 0, updatedAt: now })
        .where(eq(turns.turnId, turn.turn_id))
        .run();
      const offeredAgain = { ...turn, state: "Offered" as const };
      if (!handedOver) return this.composeOffer(tenantId, session, offeredAgain);
      await this.offerElsewhere(tenantId, session, offeredAgain);
      return null;
    }
    const detail =
      message.reason === "CredentialRefused"
        ? this.refusedSetDetail(session, turn.turn_id, hostId, message.detail)
        : message.detail;
    await this.failTurn(tenantId, turn.turn_id, message.reason, detail, message.failedAt, "Idle", message.resetsAt);
    return null;
  }

  private offeredTurn(hostId: string, message: TurnEvent | CloneFailed | TurnFailed): OfferedTurn | Refused {
    const turn = this.turnRow(message.turnId);
    const session = turn === null ? null : this.sessionRow(turn.session_id);
    if (turn === null || session === null || turn.host_id !== hostId) {
      return refused(`host ${hostId} sent ${message.type} for turn ${message.turnId}, which is not offered to it`);
    }
    return { type: "Offered", turn, session };
  }

  private async turnClaim(hostId: string, message: TurnClaim): Promise<HostReply> {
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
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const { sessions } = tenantSchema;
      const db = durableDb(this.ctx.storage, tenantSchema);
      db.update(turns).set({ state: "Running", updatedAt: now }).where(eq(turns.turnId, turn.turn_id)).run();
      db.update(sessions)
        .set({ state: "Running", updatedAt: now })
        .where(eq(sessions.sessionId, turn.session_id))
        .run();
      this.recordBoot(turn, message.retainedDisk === true, now);
      this.appendEvent({ event: "TurnStarted", turnId: turn.turn_id, sessionId: turn.session_id }, now);
      this.prebuildBuilding(turn.session_id, now);
    });
    return { type: "TurnClaimed", turnId: turn.turn_id };
  }

  private async turnEvent(tenantId: string, { turn, session }: OfferedTurn, message: TurnEvent): Promise<void> {
    const now = Date.now();
    if (message.type === "TurnRepositoryReady") return this.recordCheckout(turn, session, message);
    if (message.type === "TurnImageFetching") return;
    if (turn.state !== "Running") return;
    if (message.type === "TurnLines")
      return this.appendLines(tenantId, session, turn, message.firstLineSeq, message.lines, now);
    const held = await this.lastLineSeq(tenantId, session, turn);
    if (message.lastLineSeq !== held) {
      return this.failTurn(
        tenantId,
        turn.turn_id,
        "TranscriptGap",
        `the turn completed at lineSeq ${message.lastLineSeq}, but the control plane holds lines up to ${held}; the lines in between were lost on the channel, so send the turn again`,
        iso(now),
      );
    }
    const incomplete = this.incompleteResult(session, turn.turn_id);
    if (incomplete !== null) {
      return this.failTurn(tenantId, turn.turn_id, "HarnessExitedWithoutResult", incomplete, iso(now));
    }
    if (this.snapshotAsked(turn.turn_id)) return;

    if (message.warning !== undefined) {
      durableDb(this.ctx.storage, tenantSchema)
        .insert(tenantSchema.turnWarnings)
        .values({ turnId: turn.turn_id, warning: message.warning, createdAt: now })
        .run();
    }
    await this.requestSnapshot(tenantId, session, turn);
  }

  private recordCheckout(
    turn: TurnRow,
    session: SessionRow,
    { prebuildInputDigest }: Extract<TurnEvent, { type: "TurnRepositoryReady" }>,
  ): void {
    if (!IN_FLIGHT.includes(turn.state) || turn.box_id !== session.box_id) return;
    const { sessionPrebuildBoots, sessionPrebuildCheckouts, suspendedDisks } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    db.delete(suspendedDisks).where(eq(suspendedDisks.sessionId, session.session_id)).run();
    if (prebuildInputDigest === undefined) return;
    db.insert(sessionPrebuildCheckouts)
      .select(
        db
          .select({
            sessionId: sessionPrebuildBoots.sessionId,
            inputDigest: boundValue("input_digest", prebuildInputDigest),
          })
          .from(sessionPrebuildBoots)
          .where(eq(sessionPrebuildBoots.sessionId, session.session_id)),
      )
      .onConflictDoUpdate({ target: sessionPrebuildCheckouts.sessionId, set: { inputDigest: prebuildInputDigest } })
      .run();
  }

  private snapshotAsked(turnId: string): boolean {
    const row = durableDb(this.ctx.storage, tenantSchema)
      .select({ snapshotId: snapshotRequests.snapshotId })
      .from(snapshotRequests)
      .where(eq(snapshotRequests.turnId, turnId))
      .limit(1)
      .get();
    return row !== undefined;
  }

  private snapshotLive(turn: Pick<TurnRow, "session_id" | "turn_id">): boolean {
    const createdAfter = Date.now() + 1000 - settingsOf(this.env).snapshotDeadlineSeconds * 1000;
    const row = durableDb(this.ctx.storage, tenantSchema)
      .select({ snapshotId: snapshotRequests.snapshotId })
      .from(snapshotRequests)
      .where(
        and(
          eq(snapshotRequests.sessionId, turn.session_id),
          eq(snapshotRequests.turnId, turn.turn_id),
          gte(snapshotRequests.createdAt, createdAfter),
        ),
      )
      .limit(1)
      .get();
    return row !== undefined;
  }

  private async snapshotNotStored(
    tenantId: string,
    request: SnapshotRequestRow,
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

  private incompleteResult(session: SessionRow, turnId: string): string | null {
    if (this.setupBuild(session.session_id) !== null) return null;
    if (harnessResultOf(HarnessSchema.parse(session.harness)) === null) return null;
    const { turns } = tenantSchema;
    const result = durableDb(this.ctx.storage, tenantSchema)
      .select({ printed: turns.resultPrinted, stoppedAtToolCall: turns.stoppedAtToolCall })
      .from(turns)
      .where(eq(turns.turnId, turnId))
      .get();
    if (result?.stoppedAtToolCall === 1)
      return "the harness stopped with a tool call open. Send the turn again to continue it.";
    if (result?.printed === 1) return null;
    return "the harness exited without printing a successful result, so the turn stopped before it finished; the session's next snapshot keeps the work done so far, so send the turn again to continue it";
  }

  private async endTurn(
    tenantId: string,
    turn: TurnRow,
    now: number,
    cancel: (() => Promise<unknown>) | undefined,
    record: (ended: EndedTranscript) => { entered: SessionState; emit: boolean; resetsAt: string | undefined },
  ): Promise<void> {
    const ended = await this.endedTranscript(tenantId, turn);
    const advanced = this.ctx.storage.transactionSync(() => {
      const current = this.turnRow(turn.turn_id);
      if (current === null || !IN_FLIGHT.includes(current.state) || current.host_id !== turn.host_id) return null;
      const { entered, emit, resetsAt } = record(ended);
      const reset = resetsAt === undefined ? null : Date.parse(resetsAt);
      const resendScheduled =
        reset !== null && reset > Date.now() && this.nextQueued(turn.session_id) === null && this.resends(turn.turn_id);
      if (resendScheduled) scheduleResend(this.ctx.storage, turn.turn_id, turn.session_id, iso(reset));
      if (emit) this.sessionEntered(turn.session_id, entered, now, turn.turn_id);
      else this.scheduleStep(turn.session_id, entered, now);
      releaseConnectorCredentials(this.ctx.storage);
      const next = this.takeNextWaiting(turn.session_id, now);
      return { next, resendScheduled };
    });
    if (advanced === null) return;
    if (cancel !== undefined) await cancel();
    const { next, resendScheduled } = advanced;
    if (resendScheduled) await this.armAlarm();
    this.runningTails.delete(turn.turn_id);
    const settled = this.sessionRow(turn.session_id);
    if (next !== null && settled?.state !== "Stopping") return this.startWaiting(tenantId, turn.session_id, next);
    if (cancel !== undefined || (settled?.state !== "Idle" && settled?.state !== "Stopping")) return;
    if (this.snapshotLive(turn)) return;
    await this.requestSnapshot(tenantId, settled, turn);
  }

  private async appendLines(
    tenantId: string,
    session: SessionRow,
    turn: TurnRow,
    firstLineSeq: number,
    texts: string[],
    now: number,
  ): Promise<void> {
    const last = await this.lastLineSeq(tenantId, session, turn);
    const lastLineSeq = firstLineSeq + texts.length - 1;
    if (lastLineSeq <= last) return;
    if (firstLineSeq > last + 1) {
      return this.failTurn(
        tenantId,
        turn.turn_id,
        "TranscriptGap",
        `the turn sent lines from lineSeq ${firstLineSeq}, but the control plane holds lines up to ${last}; the lines in between were lost on the channel, so send the turn again`,
        iso(now),
      );
    }
    const fresh = texts.slice(last + 1 - firstLineSeq);
    const lines = fresh.map((text, at) =>
      toLine(tenantId, {
        session_id: session.session_id,
        line_seq: last + 1 + at,
        turn_id: turn.turn_id,
        text,
        created_at: now,
      }),
    );
    const storageKey = chunkKey(tenantId, session.session_id, turn.turn_id, last + 1, lastLineSeq);
    await this.env.STORE.put(storageKey, encodeChunk(lines).body);
    const harness = HarnessSchema.parse(session.harness);
    const readResult = harnessResultOf(harness);
    if (readResult !== null) {
      for (const text of fresh.toReversed()) {
        const result = readResult(parseJson(text));
        if (result === null) continue;
        const { turns } = tenantSchema;
        const resultPrinted = Number(result === "Success");
        const stoppedAtToolCall = Number(result === "StoppedAtToolCall");
        durableDb(this.ctx.storage, tenantSchema)
          .update(turns)
          .set({ resultPrinted, stoppedAtToolCall })
          .where(
            and(
              eq(turns.turnId, turn.turn_id),
              or(ne(turns.resultPrinted, resultPrinted), ne(turns.stoppedAtToolCall, stoppedAtToolCall)),
            ),
          )
          .run();
        break;
      }
    }
    this.rememberTail(
      turn.turn_id,
      this.runningTail(tenantId, turn).then((tail) => withChunk(tail, last + 1, lastLineSeq)),
    );

    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;
    const raw = new Set<WebSocket>();
    const compact = new Set<WebSocket>();
    for (const socket of sockets) {
      if (socket.readyState !== WebSocket.READY_STATE_OPEN) continue;
      const { transcripts, follows } = EventAttachmentSchema.parse(socket.deserializeAttachment());
      if (!transcripts) continue;
      for (const follow of follows) {
        if (follow.sessionId === session.session_id) (follow.compact ? compact : raw).add(socket);
      }
    }
    if (raw.size === 0 && compact.size === 0) return;
    const batch = {
      sessionId: session.session_id,
      turnId: turn.turn_id,
      after: last,
      sessionState: SessionStateSchema.parse(session.state),
      lastLineSeq,
    };
    const compactor = compact.size === 0 ? null : compactorOf(harness);
    for (const [isCompact, followers] of [
      [false, raw],
      [true, compact],
    ] as const) {
      if (followers.size === 0 || (isCompact && compactor === null)) continue;
      const frame = transcriptBatchFrame(lines, isCompact ? compactor : null, batch);
      const data = JSON.stringify(frame);
      for (const socket of followers) sendEvent(socket, data);
    }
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
    cancel?: () => Promise<unknown>,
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
    await this.endTurn(tenantId, turn, now, cancel, (ended) => {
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
      if ((reason === "Cancelled" || reason === "Evicted") && turn.state === "Running")
        durableDb(this.ctx.storage, tenantSchema).insert(turnCancels).values({ turnId }).run();
      const before = this.sessionRow(turn.session_id)?.state;
      const unborn = sessionState === "Idle" && turn.state === "Offered" && this.boxUnborn(turn);
      const entered = unborn ? "Stopped" : sessionState;
      const { sessions } = tenantSchema;
      durableDb(this.ctx.storage, tenantSchema)
        .update(sessions)
        .set({ state: entered, lastLineSeq: ended.lastLineSeq, updatedAt: now })
        .where(eq(sessions.sessionId, turn.session_id))
        .run();
      if (entered === "Failed") this.recordSessionFailure(turn.session_id, failure.reason, failure.detail);
      buildFailed = this.recordBuildFailure(
        turn.session_id,
        turn.state === "Offered" ? "Dispatch" : "Build",
        `turn ${turnId} failed ${failure.reason}: ${failure.detail}`,
        now,
      );
      return {
        entered,
        emit: entered !== before || (entered !== "Archived" && entered !== "Suspended"),
        resetsAt: failure.reason === "PlanLimitReached" && entered === "Idle" ? resetsAt : undefined,
      };
    });
    if (buildFailed) await this.armAlarm();
  }

  private async failBuild(sessionId: string, detail: string): Promise<void> {
    const now = Date.now();
    if (this.ctx.storage.transactionSync(() => this.recordBuildFailure(sessionId, "Upload", detail, now)))
      await this.armAlarm();
  }

  private boxUnborn(turn: TurnRow): boolean {
    const { sessions } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    return (
      db
        .select({ sessionId: sessions.sessionId })
        .from(sessions)
        .where(
          and(
            eq(sessions.sessionId, turn.session_id),
            eq(sessions.boxId, turn.box_id),
            not(
              this.sessionHasTurn(
                sessions.sessionId,
                and(
                  eq(turns.boxId, turn.box_id),
                  ne(turns.turnId, turn.turn_id),
                  ne(turns.state, "Offered"),
                  notInArray(turns.turnId, db.select({ turnId: turnFolds.turnId }).from(turnFolds)),
                ),
              ),
            ),
          ),
        )
        .limit(1)
        .get() !== undefined
    );
  }

  private async requestSnapshot(
    tenantId: string,
    session: Pick<SessionRow, "session_id" | "host_id" | "box_id">,
    turn: TurnRow,
  ): Promise<void> {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const sequence = db
      .select({ snapshotSeq: snapshotTable.snapshotSeq })
      .from(snapshotTable)
      .where(eq(snapshotTable.sessionId, session.session_id))
      .unionAll(
        db
          .select({ snapshotSeq: snapshotRequests.snapshotSeq })
          .from(snapshotRequests)
          .where(eq(snapshotRequests.sessionId, session.session_id)),
      )
      .unionAll(
        db
          .select({ snapshotSeq: snapshotFailures.snapshotSeq })
          .from(snapshotFailures)
          .where(eq(snapshotFailures.sessionId, session.session_id)),
      )
      .as("snapshot_sequence");
    const latest = db
      .select({ seq: max(sequence.snapshotSeq) })
      .from(sequence)
      .get();
    const now = Date.now();
    const snapshotId = newId();
    const snapshotSeq = (latest?.seq ?? 0) + 1;
    const capture = this.setupBuild(session.session_id) === null ? "work" : "layer";
    const storageKey = `${tenantId}/${session.session_id}/${capture}/${String(snapshotSeq).padStart(8, "0")}-${snapshotId}`;
    const request = {
      snapshotId,
      sessionId: session.session_id,
      boxId: session.box_id,
      turnId: turn.turn_id,
      snapshotSeq,
      storageKey,
    };
    db.insert(snapshotRequests)
      .values({ ...request, createdAt: now })
      .run();
    await this.host(session.host_id).send(await this.snapshotOrder(request, now));
  }

  private async snapshotOrder(
    request: SnapshotRequestRow,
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
    request: SnapshotRequestRow,
    message: Extract<HostMessage, { type: "SnapshotDone" }>,
  ): Promise<
    | { kind: "Rejected"; detail: string }
    | { kind: "Answered" }
    | { kind: "Stored"; now: number; completes: boolean; next: string | null; layered: boolean }
  > {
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
    return this.ctx.blockConcurrencyWhile(async () => {
      const stillPending = durableDb(this.ctx.storage, tenantSchema)
        .select({ snapshotId: snapshotRequests.snapshotId })
        .from(snapshotRequests)
        .where(eq(snapshotRequests.snapshotId, request.snapshotId))
        .get();
      if (stillPending === undefined) return { kind: "Answered" };
      return { kind: "Stored", ...this.storeSnapshot(request, message.sizeBytes, message.digest, ended) };
    });
  }

  private recordSnapshotFailure(
    request: SnapshotRequestRow,
    reason: string,
    detail: string,
    failedAt: string,
  ): boolean {
    return this.ctx.storage.transactionSync(() => this.writeSnapshotFailure(request, reason, detail, failedAt));
  }

  private writeSnapshotFailure(request: SnapshotRequestRow, reason: string, detail: string, failedAt: string): boolean {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const ended = db
      .delete(snapshotRequests)
      .where(eq(snapshotRequests.snapshotId, request.snapshotId))
      .returning({ snapshotId: snapshotRequests.snapshotId })
      .get();
    if (ended === undefined) return false;
    this.touchDrain(request.sessionId);
    db.insert(snapshotFailures)
      .values({ ...request, reason, detail, failedAt, createdAt: Date.now() })
      .run();
    return true;
  }

  private async snapshotAnswer(
    tenantId: string,
    hostId: string,
    message: Extract<HostMessage, { type: "SnapshotDone" | "SnapshotFailed" }>,
  ): Promise<Refused | null> {
    const notStored = async (reason: SnapshotNotStored["reason"]): Promise<null> => {
      await this.host(hostId).send({ type: "SnapshotNotStored", snapshotId: message.snapshotId, reason });
      return null;
    };
    const db = durableDb(this.ctx.storage, tenantSchema);
    const answered = (): Promise<null> | null => {
      const stored = db
        .select({ snapshotId: snapshotTable.snapshotId })
        .from(snapshotTable)
        .where(eq(snapshotTable.snapshotId, message.snapshotId))
        .get();
      return stored === undefined ? notStored("RequestNotPending") : null;
    };
    const request = db.select().from(snapshotRequests).where(eq(snapshotRequests.snapshotId, message.snapshotId)).get();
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
      await this.failBuild(session.session_id, detail);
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
      await this.failBuild(session.session_id, outcome.detail);
      await this.snapshotNotStored(tenantId, request, outcome.detail);
      if (session.state === "Stopping") await this.returnToIdle(tenantId, session.session_id);
      return notStored("Rejected");
    }
    const { now, next, layered } = outcome;
    if (layered) {
      await this.armAlarm();
      await this.flushSnapshotDeletions(tenantId, now);
    }
    if (next !== null) await this.startWaiting(tenantId, request.sessionId, next);
    if (this.sessionRow(session.session_id)?.state === "Stopping") {
      await this.stopBox(tenantId, session);
    }
    await this.collectSnapshots(tenantId, request, now);
    return null;
  }

  private storeSnapshot(
    request: SnapshotRequestRow,
    sizeBytes: number,
    digest: string,
    ended: EndedTranscript | null,
  ): { now: number; completes: boolean; next: string | null; layered: boolean } {
    const { sessions, turns } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const now = Date.now();
    const completes = this.turnRow(request.turnId)?.state === "Running";
    let layered = false;
    const next = this.ctx.storage.transactionSync(() => {
      db.delete(snapshotRequests).where(eq(snapshotRequests.snapshotId, request.snapshotId)).run();
      db.insert(snapshotTable)
        .values({ ...request, sizeBytes, createdAt: now, updatedAt: now })
        .run();
      layered = this.publishLayer(request.sessionId, { storageKey: request.storageKey, digest, sizeBytes }, now);
      const state = layered ? "Stopping" : "Idle";
      if (!completes || ended === null) {
        if (layered) this.setSessionState(request.sessionId, state, now);
        return null;
      }
      db.update(turns)
        .set({ state: "Completed", lineCount: ended.lineCount, updatedAt: now })
        .where(eq(turns.turnId, request.turnId))
        .run();
      db.update(sessions)
        .set({ state, lastLineSeq: ended.lastLineSeq, updatedAt: now })
        .where(eq(sessions.sessionId, request.sessionId))
        .run();
      this.appendEvent({ event: "TurnCompleted", turnId: request.turnId, sessionId: request.sessionId }, now);
      this.turnSettled({ kind: "Completed", sessionId: request.sessionId, turnId: request.turnId }, now);
      this.sessionEntered(request.sessionId, state, now, request.turnId);
      releaseConnectorCredentials(this.ctx.storage);
      return this.takeNextWaiting(request.sessionId, now);
    });
    if (completes) this.runningTails.delete(request.turnId);
    this.touchDrain(request.sessionId);
    return { now, completes, next, layered };
  }
}
