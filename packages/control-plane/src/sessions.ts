import {
  type BulkSessionEditResultSchema,
  BulkSessionEditSchema,
  CredentialHandoverListQuerySchema,
  CredentialHandoverPageSchema,
  ExpiredCredentialRefusalSchema,
  ProblemSchema,
  SessionBaseSchema,
  SessionListQuerySchema,
  SessionPageSchema,
  SessionPatchSchema,
  SessionPathSchema,
  SessionStartFromIssueSchema,
  SessionStartSchema,
  type SessionStatusPageSchema,
  SessionStopQuerySchema,
  SessionTagsPatchSchema,
  SessionTagsSchema,
  type SessionViewSchema,
  SnapshotListQuerySchema,
  SnapshotPageSchema,
  StartRefusalSchema,
  SteerCreateSchema,
  SteerListQuerySchema,
  SteerPageSchema,
  type SteerSchema,
  StopFailureListQuerySchema,
  StopFailurePageSchema,
  TranscriptQuerySchema,
  type TurnCredentialRefusedSchema,
  TurnListQuerySchema,
  TurnPageSchema,
  TurnPathSchema,
  TurnSendSchema,
} from "@tumpel/schemas";
import { validate as isUuid } from "uuid";
import { z } from "zod";
import { boundedTo } from "./bounded-detail.ts";
import { compactorOf } from "./compact.ts";
import { DISCONNECTED_FIX, disconnectedDetail } from "./connector-rows.ts";
import { credentialProblem } from "./credentials.ts";
import { deployInProgress } from "./deploy-drain.ts";
import { githubRepository, notARepository, readIssue, repositoryUrl } from "./github.ts";
import {
  defaultEntry,
  GOAL_FOLDS,
  GOAL_TURN_CAP,
  HARNESS_CATALOG,
  type HarnessCatalogEntry,
} from "./harness-catalog.ts";
import { type CredentialRefusal, harnessCredentialOf, unsupportedModel } from "./harness-credentials.ts";
import { type HostRecord, hostOf, listHostRecords, type Outcome } from "./hosts.ts";
import { decodedSegment, issues, json, noContent, parseBody, problem, queryOf, type Refused, refuse } from "./http.ts";
import { type Caller, whoamiOf } from "./identity.ts";
import type { Env } from "./index.ts";
import { listQuery, pagedQuery } from "./paging.ts";
import {
  degradedOnly,
  diskShortDetail,
  fullUsages,
  memoryAction,
  type NeverPlaceableCause,
  placementRefusals,
  pressureOn,
  reservationLimit,
  slotsHeldDetail,
  type Unplaceable,
} from "./placement.ts";
import { nameCall } from "./rate-limit.ts";
import { imageNotReleased, releaseUnreadable } from "./releases.ts";
import { type PersonaSecretRead, type SecretSetUnionRefused, unreadableSecretSet } from "./secret-members.ts";
import { settingsOf } from "./settings.ts";
import { PagedSessionStatusQuerySchema, type TenantInput, type TenantResult, tenantApi } from "./tenant-api.ts";
import {
  SESSION_TAG_LIMIT,
  type Session,
  type SessionFilter,
  type SessionStart,
  type SessionStarted,
  type Snapshot,
  type StartedSession,
  type StartedSessionFromIssue,
  type Turn,
  type TurnFailure,
  type TurnSend,
} from "./tenant-sessions.ts";
import { ticketBranch, ticketPrompt } from "./ticket-prompt.ts";
import {
  chunksFrom,
  chunksWithin,
  DEFAULT_PAGE_BYTES,
  decodeLines,
  emptyPage,
  pageOf,
  type Range,
  type StoredChunk,
  type TranscriptCursor,
  type TranscriptLine,
  type TranscriptPage,
  transcriptPage,
  transcriptPrefix,
} from "./transcript.ts";
import { dropRoute } from "./trigger-routes.ts";

export type TranscriptQuery = z.infer<typeof TranscriptQuerySchema>;
const PAGE_LIMIT = SessionListQuerySchema.shape.limit;
const HOST_ID = SessionListQuerySchema.shape.hostId.unwrap();
const malformedHostId: z.core.$ZodErrorMap = (issue) =>
  issue.code === "invalid_format" && issue.format === "uuid"
    ? "must be a UUID; copy the ID from the host list or a host read"
    : undefined;
const unpagedList: z.core.$ZodErrorMap = (issue) =>
  issue.input === undefined
    ? "a session list reads one page: send limit (1 to 50), and after set to the last session of a page as its `<key>:<sessionId>` cursor to read the next"
    : undefined;

const PERSONA_ID = SessionListQuerySchema.shape.personaId.unwrap();
const malformedPersonaId: z.core.$ZodErrorMap = (issue) =>
  issue.code === "invalid_format" && issue.format === "uuid"
    ? "must be a UUID; copy the ID from the persona list or a persona read"
    : undefined;
const STARTED_RANGE = z.string().datetime({ offset: true });

export const SessionListQueryWithLegacyFilters = SessionListQuerySchema.extend({
  hostId: HOST_ID.clone({
    ...HOST_ID.def,
    error: malformedHostId,
  }).optional(),
  personaId: PERSONA_ID.clone({
    ...PERSONA_ID.def,
    error: malformedPersonaId,
  }).optional(),
  startedAfter: STARTED_RANGE.optional(),
  startedBefore: STARTED_RANGE.optional(),
  title: z.string().min(1).max(128).optional(),
  limit: PAGE_LIMIT.clone({ ...PAGE_LIMIT.def, error: unpagedList }),
});
export type SessionListQuery = z.infer<typeof SessionListQueryWithLegacyFilters>;
type SessionPage = z.infer<typeof SessionPageSchema>;
type Steer = z.infer<typeof SteerSchema>;
type SessionStopQuery = z.infer<typeof SessionStopQuerySchema>;
export type SessionStartFromIssue = z.infer<typeof SessionStartFromIssueSchema>;

type Accepted<T> = Extract<Outcome<T>, { ok: true }>;

const ok = <T>(value: T): Accepted<T> => ({ ok: true, value });

export const sessionNotFound = (sessionId: string): Refused =>
  refuse(404, {
    code: "NotFound",
    title: "No such session",
    detail: `your tenant has no session ${sessionId}`,
    fix: "List your sessions and use one of their ids",
  });

const SessionNameSchema = SessionBaseSchema.shape.name.unwrap();

const SESSION_SEGMENT_MAX = 64 * 12;

const malformedSessionReference = (detail: string): Refused =>
  refuse(400, {
    code: "InvalidRequest",
    title: "Not a session id or name",
    detail,
    fix: "Name the session by its sessionId or by its name, such as wise owl",
  });

const sessionArchived = (sessionId: string, refused: string): Refused =>
  refuse(409, {
    code: "SessionArchived",
    title: "Session archived",
    detail: `session ${sessionId} is archived and takes no ${refused}`,
    fix: "Start a new session; the archived session's transcript stays readable",
  });

const hostOffline = async (env: Env, caller: Caller, session: Session, retry: string): Promise<Refused | null> => {
  if (session.state === "Queued") return null;
  const host = await hostOf(env.DB, caller.tenantId, session.hostId);
  if (host !== null && host.state !== "Revoked" && session.state !== "Unknown") return null;
  return refuse(409, {
    code: "HostOffline",
    title: "Host offline",
    detail:
      host === null
        ? "the session's host is no longer enrolled"
        : host.state === "Revoked"
          ? `the session runs on host ${host.name}, which is Revoked`
          : `the session runs on host ${host.name}, which has not reported to the control plane within its heartbeat grace`,
    fix: `Start tumpel-supervisor run on that host, then ${retry}`,
  });
};

const turnNotFound = (turnId: string): Refused =>
  refuse(404, {
    code: "NotFound",
    title: "No such turn",
    detail: `your tenant has no turn ${turnId}`,
    fix: "List the session's turns and use one of their ids",
  });

const credentialRefused = (refusal: CredentialRefusal, owner: string, harness: string, retry: string): Refused =>
  refuse(422, credentialProblem(refusal, owner, harness, retry));

export const why = (refused: Unplaceable): string => {
  const named = refused.host.name;
  if (refused.reason === "Paused") return `${named} is paused`;
  if (refused.reason === "NotOnline" && refused.host.state === "Offline")
    return `${named} has not reported to the control plane within its heartbeat grace and counts as Degraded until it sends a heartbeat`;
  if (refused.reason === "NotOnline") return `${named} is ${refused.host.state}`;
  if (refused.reason === "NotHealthy") return `${named} reports itself ${refused.host.reportedHealth}`;
  if (refused.reason === "NoImage") {
    const { harness, harnessVersion, architectures } = refused.image;
    const carried =
      architectures.length === 0
        ? `no ${harness} ${harnessVersion} guest image`
        : `${harness} ${harnessVersion} guest images for ${architectures.join(", ")} only`;
    return `${named} is ${refused.host.architecture}, and the current release carries ${carried}`;
  }
  if (refused.reason === "NoConnectors") {
    return `${named} runs a supervisor too old to serve connectors`;
  }
  if (refused.reason === "UnderPressure") {
    return `${named} reports ${pressureOn(refused.usage)}, so it takes no new box until a report shows it above the floor`;
  }
  if (refused.reason === "Full") return `${named} ${slotsHeldDetail(refused.usage)}`;
  if (refused.reason === "NoDisk") {
    return `${named} ${diskShortDetail(refused.usage, refused.host.diskOversubscriptionPercent, refused.boxDiskMib)}`;
  }
  return `${named} has ${reservationLimit(refused.usage, refused.host.memoryOversubscriptionPercent)}, its boxes reserve ${refused.usage.memoryHeldMib} MiB of it, and this box needs ${refused.boxMemoryMib} MiB`;
};

const capitalized = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

const roomless = (hosts: readonly Unplaceable[]): boolean =>
  hosts.some(
    ({ reason }) => reason === "Full" || reason === "MemoryFull" || reason === "UnderPressure" || reason === "Paused",
  );

const resumable = (hosts: readonly Unplaceable[], fix: string): string =>
  hosts.some(({ reason }) => reason === "Paused")
    ? `Resume a paused host, or ${fix.charAt(0).toLowerCase()}${fix.slice(1)}`
    : fix;

const roomFix = (hosts: readonly Unplaceable[], box: "Session" | "Setup", retry: string): string => {
  const full = fullUsages(hosts);
  return full.length > 0
    ? capitalized(memoryAction(full, box, retry))
    : `Wait for the host's running boxes to free a slot, memory or disk, or enrol another host, then ${retry}`;
};

export const placeableFix = (hosts: Unplaceable[], box: "Session" | "Setup", retry: string): string =>
  resumable(hosts, unpausedFix(hosts, box, retry));

const unpausedFix = (hosts: Unplaceable[], box: "Session" | "Setup", retry: string): string => {
  const [lacking] = hosts.flatMap((each) => (each.reason === "NoImage" ? [each.image] : []));
  if (lacking === undefined && hosts.some(({ reason }) => reason === "NoConnectors")) {
    return `Let a host update its supervisor to the current release, or use a persona without connectors, then ${retry}`;
  }
  if (lacking === undefined && hosts.some(({ reason }) => reason === "NoDisk")) {
    return box === "Setup"
      ? `Free disk on a host or enrol a host with more disk, then ${retry}`
      : `Lower the persona's boxDiskMib, free disk on a host, or enrol a host with more disk, then ${retry}`;
  }
  if (lacking === undefined && roomless(hosts)) return roomFix(hosts, box, retry);
  if (lacking === undefined) {
    return `Start the supervisor on a host, or enrol a new host, then ${retry}`;
  }
  const { harness, harnessVersion, architectures } = lacking;
  if (architectures.length === 0) {
    return `Ask the operator, who publishes releases, for one that carries a ${harness} ${harnessVersion} guest image, then ${retry}`;
  }
  return `Start the supervisor on an ${architectures.join(" or ")} host, or enrol a new one, then ${retry}`;
};

type PlacementRefusalCode = "PoolExhausted" | "NoHostAvailable" | "HostDegraded" | "ImageNotReleased";

export const startRefusal = (
  code: z.infer<typeof StartRefusalSchema>["code"],
  detail: string,
): z.infer<typeof StartRefusalSchema> => ({
  code,
  detail: boundedTo(StartRefusalSchema.shape.detail.maxLength, detail),
});

export const unplaced = (
  tenantRefusals: Parameters<typeof placementRefusals>[0],
  retry: string,
  refusal?: string,
): Refused<PlacementRefusalCode> => {
  const hosts = placementRefusals(tenantRefusals);
  if (hosts.length === 0) return neverPlaceableProblem({ reason: "NoHost" }, retry);
  const [first] = hosts;
  if (
    first?.reason === "NoImage" &&
    first.image.architectures.length === 0 &&
    hosts.every((host) => host.reason === "NoImage")
  ) {
    return neverPlaceableProblem({ reason: "NotReleased", image: first.image }, retry);
  }
  const detail = hosts.map(why).join(", ");
  if (first !== undefined && refusal !== undefined) {
    return refuse(409, {
      code: "HostDegraded",
      title: "Host refused the prompt",
      detail: `host ${first.host.name} did not take the prompt, so it does not run: ${refusal}`,
      fix: `Fix what the host reports, then ${retry}`,
    });
  }
  if (hosts.length === 1 && first?.reason === "NotOnline" && first.host.state === "Online") {
    return refuse(409, {
      code: "HostDegraded",
      title: "Host gave no answer",
      detail: `host ${first.host.name} did not take the prompt within 3 seconds, so it does not run`,
      fix: `Check that tumpel-supervisor runs on that host and reaches the control plane, then ${retry}`,
    });
  }
  if (degradedOnly(hosts)) {
    return refuse(409, {
      code: "HostDegraded",
      title: "No healthy host",
      detail: `no host of your tenant is healthy: ${detail}`,
      fix: `Check that tumpel-supervisor runs on a host and reaches the control plane, then ${retry}`,
    });
  }
  if (roomless(hosts)) {
    return refuse(409, {
      code: "PoolExhausted",
      title: "No host has room for another box",
      detail: `no host of your tenant has room for another box: ${detail}`,
      fix: resumable(hosts, roomFix(hosts, "Session", retry)),
    });
  }
  return refuse(409, {
    code: "NoHostAvailable",
    title: "No host can take the session",
    detail: `no host of your tenant can take a session: ${detail}`,
    fix: placeableFix(hosts, "Session", retry),
  });
};

export const neverPlaceableProblem = (
  cause: NeverPlaceableCause,
  retry: string,
): Refused<"NoHostAvailable" | "ImageNotReleased"> => {
  switch (cause.reason) {
    case "NoHost":
      return refuse(409, {
        code: "NoHostAvailable",
        title: "No host online",
        detail: "your tenant has no hosts",
        fix: `Enrol a host and start the supervisor on it, then ${retry}`,
      });
    case "NotReleased":
      return refuse(422, imageNotReleased(cause.image.harness, cause.image.harnessVersion, retry));
    case "NoArchitecture":
      return refuse(409, {
        code: "NoHostAvailable",
        title: "No host can take the session",
        detail: `no host of your tenant is ${cause.image.architectures.join(" or ")}, the architectures the ${cause.image.harness} ${cause.image.harnessVersion} guest image is released for`,
        fix: `Start the supervisor on an ${cause.image.architectures.join(" or ")} host, or enrol a new one, then ${retry}`,
      });
    case "OverBudget":
      return refuse(409, {
        code: "NoHostAvailable",
        title: "No host can take the session",
        detail: `the session's box needs ${cause.boxMemoryMib} MiB of memory and ${cause.boxDiskMib} MiB of disk, and the largest admission budget of any host is ${cause.memoryBudgetMib} MiB of memory and ${cause.diskBudgetMib} MiB of disk`,
        fix: `Lower the session's boxMemoryMib or the persona's boxDiskMib, raise a host's oversubscription percent, or enrol a larger host, then ${retry}`,
      });
  }
};

export const stranded = (
  session: { sessionId: string; hostId: string },
  hosts: HostRecord[],
  missingTurnIds: string[],
): Refused<"HostOffline"> => {
  const host = hosts.find((listed) => listed.hostId === session.hostId);
  if (host === undefined) {
    throw new Error(`session ${session.sessionId} runs on host ${session.hostId}, which its tenant does not list`);
  }
  return refuse(409, {
    code: "HostOffline",
    title: "Host offline",
    detail: `the session runs on host ${host.name}, which is ${host.state}, and its snapshots miss ${missingTurnIds.length} completed ${missingTurnIds.length === 1 ? "turn" : "turns"}, so it cannot move to another host`,
    fix:
      host.state === "Revoked"
        ? "The host was revoked and cannot snapshot those turns; enrol a new host"
        : "Start tumpel-supervisor run on that host so it snapshots those turns, then send the turn again",
  });
};

const tenantOf = (env: Env, caller: Caller) => tenantApi(env.TENANT, caller.tenantId);

const personaNotFound = (personaId: string): Refused =>
  refuse(404, {
    code: "NotFound",
    title: "No such persona",
    detail: `your tenant owns no persona ${personaId}`,
    fix: "List your personas and start with one of their ids",
  });

export interface StartCheck {
  personaId: string;
  union: PersonaSecretRead;
  model: string | null;
  operation: string;
  now: number;
}

type CheckFailure =
  | (Refused & { kind: "PersonaNotFound" | "Catalog" | "ModelUnsupported" | "SecretSetUnreadable" })
  | (Refused & { kind: "CredentialRefused" })
  | (Refused & { kind: "SecretSetUnionRefused" });

type StartFailure =
  | CheckFailure
  | (Refused & {
      kind:
        | "ConnectorDisconnected"
        | "TagsOverLimit"
        | "Draining"
        | "ReleaseUnreadable"
        | "PrebuildFailing"
        | "PrebuildFailed";
    })
  | (Refused<PlacementRefusalCode> & { kind: "Unplaced" })
  | (Refused<"NoHostAvailable" | "ImageNotReleased"> & { kind: "NeverPlaceable" });

type StartReply<T> = Accepted<T> | StartFailure;

export const checkStart = (check: StartCheck): Accepted<HarnessCatalogEntry> | CheckFailure => {
  const { union, personaId } = check;
  if (union.kind === "PersonaNotFound") return { ...personaNotFound(personaId), kind: union.kind };
  if (union.kind === "SecretSetUnionRefused") return secretUnionConflict(union);
  if (union.kind === "Unreadable") {
    return { kind: "SecretSetUnreadable", ...refuse(409, unreadableSecretSet(check.operation, union)) };
  }
  const { persona } = union;
  const entry = defaultEntry(persona.harness);
  if (entry === undefined) {
    return {
      kind: "Catalog",
      ...refuse(422, {
        code: "HarnessNotInCatalog",
        title: "Harness not in the catalog",
        detail: `persona ${persona.name} runs ${persona.harness}, which the catalog does not list; it holds ${HARNESS_CATALOG.map((listed) => `${listed.harness} ${listed.harnessVersion}`).join(", ")}`,
        fix: "Start with a persona on a harness the catalog lists",
      }),
    };
  }
  if (check.model === null) return ok(entry);
  const credential = harnessCredentialOf(entry, union.members, check.model, check.now);
  if (credential?.kind === "Expired") {
    return {
      kind: "CredentialRefused",
      ...credentialRefused(
        credential,
        `secret set${union.names.length === 1 ? "" : "s"} ${union.names.join(", ")} of persona ${persona.name}`,
        persona.harness,
        "start again",
      ),
    };
  }
  const unsupported = unsupportedModel(credential, check.model);
  if (unsupported !== null) {
    return {
      kind: "ModelUnsupported",
      ...refuse(422, {
        code: "InvalidRequest",
        title: "Model not listed for the credential",
        detail: `persona ${persona.name} runs ${persona.harness} with ${unsupported.name}, which takes only ${unsupported.allowed.join(", ")}; ${unsupported.model} is not one of them`,
        fix: "Start again with one of the listed models",
      }),
    };
  }
  return ok(entry);
};

export const startable = async (
  env: Env,
  tenantId: string,
  personaId: string,
  model: string | undefined,
  operation: string,
  now: number,
): Promise<Accepted<HarnessCatalogEntry> | CheckFailure> => {
  const tenant = tenantApi(env.TENANT, tenantId);
  const { read: union } = await tenant.call("readPersonaSecretKeys", { tenantId, personaId });
  return checkStart({ personaId, union, model: model ?? null, operation, now });
};

export const startTarget = (repository: string): Outcome<string> => {
  const target = githubRepository(repository);
  return target === null ? refuse(422, notARepository(repository)) : ok(repositoryUrl(target));
};

const prepareStart = async (
  env: Env,
  caller: Caller,
  start: SessionStart,
  endpoint: string,
  checked: HarnessCatalogEntry,
): Promise<TenantInput<"startSession">["input"]> => ({
  principalId: caller.principalId,
  startedBy: caller.origin,
  hosts: await listHostRecords(env, caller.tenantId),
  harness: checked.harness,
  harnessVersion: checked.harnessVersion,
  endpoint,
  start,
});

const connectorDisconnected = (names: string[]): Refused =>
  refuse(409, {
    code: "ConnectorDisconnected",
    title: "Connector not connected",
    detail: disconnectedDetail(names),
    fix: DISCONNECTED_FIX,
  });

export const secretUnionConflict = (refusal: SecretSetUnionRefused): Refused & { kind: "SecretSetUnionRefused" } => ({
  kind: refusal.kind,
  ...refuse(409, {
    code: "Conflict",
    title: "Persona secret sets conflict",
    detail: refusal.detail,
    fix: "Update the persona's secret sets or their members, then try again",
  }),
});

export const placed = <T>(
  started:
    | SessionStarted<T>
    | SecretSetUnionRefused
    | { kind: "Unplaced"; hosts: Parameters<typeof placementRefusals>[0]; refusal?: string }
    | z.infer<typeof TurnCredentialRefusedSchema>,
  harness: string,
): StartReply<T> => {
  if (started.kind === "SecretSetUnionRefused") return secretUnionConflict(started);
  if (started.kind === "CredentialRefused") {
    const owner = `the secret set of persona ${started.personaId}`;
    if (started.refusal.kind === "ModelUnsupported") {
      return {
        kind: started.refusal.kind,
        ...refuse(422, credentialProblem(started.refusal, owner, harness, "start again")),
      };
    }
    return {
      kind: started.kind,
      ...credentialRefused(ExpiredCredentialRefusalSchema.parse(started.refusal), owner, harness, "start again"),
    };
  }
  if (started.kind === "Unplaced")
    return { kind: started.kind, ...unplaced(started.hosts, "start again", started.refusal) };
  if (started.kind === "NeverPlaceable")
    return { kind: started.kind, ...neverPlaceableProblem(started.cause, "start again") };
  if (started.kind === "ConnectorDisconnected") {
    return { kind: started.kind, ...connectorDisconnected(started.names) };
  }
  if (started.kind === "TagsOverLimit") {
    return {
      kind: started.kind,
      ...refuse(422, {
        code: "InvalidRequest",
        title: "Too many tags",
        detail: `The session would carry ${started.tagCount} tags, including inherited crew tags. A session carries at most ${SESSION_TAG_LIMIT} tags.`,
        fix: `Reduce the total by ${started.tagCount - SESSION_TAG_LIMIT} tags and start the session again`,
      }),
    };
  }
  if (started.kind === "Draining") return { kind: started.kind, ...refuse(503, deployInProgress("start again")) };
  if (started.kind === "PrebuildFailing" || started.kind === "PrebuildFailed") {
    const key =
      started.failedKey === null
        ? ""
        : `; the failed key is input digest ${started.failedKey.inputDigest} on base image ${started.failedKey.guestImageDigest}`;
    return {
      kind: started.kind,
      ...refuse(409, {
        code: started.kind,
        title: started.kind === "PrebuildFailing" ? "Prebuild failing" : "Prebuild failed",
        detail: boundedTo(
          ProblemSchema.shape.detail.maxLength,
          `the prebuild configuration ${started.prebuildConfigurationId} of the repository is ${started.kind === "PrebuildFailing" ? `Failing (${started.reason})` : "Failed"}: ${started.detail}${key}`,
        ),
        fix:
          started.kind === "PrebuildFailing"
            ? "Start the session again with noPrebuild, or fix what the detail names so the next build succeeds"
            : "Start the session again with noPrebuild, or fix what the detail names and set the prebuild configuration Active",
      }),
    };
  }
  if (started.kind === "ReleaseUnreadable") {
    return { kind: started.kind, ...refuse(422, releaseUnreadable(started.detail, "start again")) };
  }
  return ok(started.started);
};

export type SendFailure =
  | (Refused & {
      kind:
        | "NotFound"
        | "Archived"
        | "GoalRefused"
        | "Stranded"
        | "Draining"
        | "ReleaseUnreadable"
        | "Failed"
        | "ConnectorDisconnected";
    })
  | (Refused<PlacementRefusalCode> & { kind: "Unplaced" })
  | (Refused & { kind: "CredentialRefused" | "ModelUnsupported" })
  | (Refused & { kind: "SecretSetUnionRefused" });

export const refusalCode = (reply: StartFailure | SendFailure): z.infer<typeof StartRefusalSchema>["code"] | null => {
  switch (reply.kind) {
    case "Catalog":
      return "HarnessNotInCatalog";
    case "ModelUnsupported":
      return "ModelUnsupported";
    case "CredentialRefused":
      return "CredentialExpired";
    case "Stranded":
    case "Unplaced":
    case "NeverPlaceable":
    case "PersonaNotFound":
    case "SecretSetUnreadable":
    case "SecretSetUnionRefused":
    case "ConnectorDisconnected":
    case "TagsOverLimit":
    case "PrebuildFailing":
    case "PrebuildFailed":
    case "Draining":
    case "ReleaseUnreadable":
    case "NotFound":
    case "Archived":
    case "GoalRefused":
    case "Failed":
      return null;
  }
};

type Refusing =
  | { operation: "Start"; start: Pick<SessionStart, "personaId" | "model" | "tags"> }
  | { operation: "Send"; sessionId: string };

const recordRefusal = async <T>(
  env: Env,
  caller: Caller,
  refusing: Refusing,
  reply: Accepted<T> | StartFailure | SendFailure,
  now: number,
): Promise<Outcome<T>> => {
  if (reply.ok) return reply;
  const code = refusalCode(reply);
  if (code === null) return reply;
  const refusal = startRefusal(code, reply.problem.detail);
  const tenant = tenantOf(env, caller);
  if (refusing.operation === "Start") {
    await tenant.call("recordStartRefusal", {
      tenantId: caller.tenantId,
      refusal,
      personaId: refusing.start.personaId,
      model: refusing.start.model,
      caller: caller.origin,
      requestedTags: refusing.start.tags ?? [],
      now,
    });
  } else {
    await tenant.call("recordSendRefusal", {
      tenantId: caller.tenantId,
      refusal,
      caller: caller.origin,
      sessionId: refusing.sessionId,
      now,
    });
  }
  return reply;
};

export const startSession = async (
  env: Env,
  caller: Caller,
  start: SessionStart,
  endpoint: string,
  now: number,
): Promise<Outcome<StartedSession>> => {
  const repository = startTarget(start.repository);
  if (!repository.ok) return repository;
  const checked = await startable(env, caller.tenantId, start.personaId, start.model, "sessions.start", now);
  if (!checked.ok) return recordRefusal(env, caller, { operation: "Start", start }, checked, now);
  const input = await prepareStart(env, caller, { ...start, repository: repository.value }, endpoint, checked.value);
  const { started } = await tenantOf(env, caller).call("startSession", { tenantId: caller.tenantId, input, now });
  return recordRefusal(env, caller, { operation: "Start", start }, placed(started, checked.value.harness), now);
};

export const startSessionFromIssue = async (
  env: Env,
  caller: Caller,
  start: SessionStartFromIssue,
  endpoint: string,
  now: number,
): Promise<Outcome<StartedSessionFromIssue>> => {
  const target = githubRepository(`${start.owner}/${start.name}`);
  if (target === null) return refuse(422, notARepository(`${start.owner}/${start.name}`));
  const issueUrl = `${repositoryUrl(target)}/issues/${start.issueNumber}`;
  const tenant = tenantOf(env, caller);
  const checked = await startable(env, caller.tenantId, start.personaId, start.model, "sessions.start", now);
  if (!checked.ok) return recordRefusal(env, caller, { operation: "Start", start }, checked, now);
  const { read: token } = await tenant.call("repositoryReadToken", {
    tenantId: caller.tenantId,
    personaId: start.personaId,
    repository: target,
    now,
    permissions: { issues: "read" },
  });
  if (token.kind === "Refused") {
    return refuse(409, {
      code: "RepositoryUnreadable",
      title: "Repository unreadable",
      detail: token.detail,
      fix: "Give the GitHub App installation or the persona's GITHUB_TOKEN read access to the repository, then start again",
    });
  }
  const read = await readIssue(
    (url, init) => fetch(url, init),
    env.GITHUB_API_ORIGIN,
    token.token,
    target,
    start.issueNumber,
  );
  if (!read.ok && (read.status === 404 || read.status === 410)) {
    return refuse(404, {
      code: "IssueNotFound",
      title: "No such issue",
      detail: `${issueUrl} does not exist or was deleted: ${read.detail}`,
      fix: `List the open issues of ${target.owner}/${target.name} and start from one of them`,
    });
  }
  if (!read.ok) {
    return refuse(409, {
      code: "RepositoryUnreadable",
      title: "Issue unreadable",
      detail: `${issueUrl} could not be read: ${read.detail}`,
      fix: "Give the GitHub App installation or the persona's GITHUB_TOKEN read access to the repository's issues, then start again",
    });
  }
  const issue = read.value;
  if (issue.pull_request !== undefined || issue.state !== "open") {
    return refuse(409, {
      code: "IssueNotOpen",
      title: "Issue not open",
      detail: `${issue.html_url} is ${issue.pull_request === undefined ? `a ${issue.state} issue` : "a pull request"}, and a session starts from an open issue only`,
      fix: `List the open issues of ${target.owner}/${target.name} and start from one of them`,
    });
  }
  const branch = ticketBranch(issue);
  const prompt = ticketPrompt({
    owner: target.owner,
    repo: target.name,
    issue: { number: issue.number, title: issue.title, body: issue.body ?? "", url: issue.html_url },
    branch,
  });
  const input = await prepareStart(
    env,
    caller,
    {
      personaId: start.personaId,
      repository: repositoryUrl(target),
      ...(start.model === undefined ? {} : { model: start.model }),
      prompt,
      tags: start.tags,
      ...(start.noPrebuild === undefined ? {} : { noPrebuild: start.noPrebuild }),
      ...(start.boxMemoryMib === undefined ? {} : { boxMemoryMib: start.boxMemoryMib }),
    },
    endpoint,
    checked.value,
  );
  const { started } = await tenant.call("startSessionFromIssue", {
    tenantId: caller.tenantId,
    input,
    issue: { issueNumber: issue.number, title: issue.title, htmlUrl: issue.html_url, branch },
    now,
  });
  return recordRefusal(env, caller, { operation: "Start", start }, placed(started, checked.value.harness), now);
};

export const getSession = async (env: Env, caller: Caller, sessionId: string): Promise<Outcome<Session>> => {
  const { session } = await tenantOf(env, caller).call("getSession", { tenantId: caller.tenantId, sessionId });
  return session === null ? sessionNotFound(sessionId) : ok(session);
};

const readSessionView = async (
  env: Env,
  caller: Caller,
  sessionId: string,
): Promise<Outcome<z.infer<typeof SessionViewSchema>>> => {
  const { view } = await tenantOf(env, caller).call("readSessionView", { tenantId: caller.tenantId, sessionId });
  return view === null ? sessionNotFound(sessionId) : ok(view);
};

const listSessionStatuses = async (
  env: Env,
  caller: Caller,
  query: z.infer<typeof PagedSessionStatusQuerySchema>,
): Promise<Outcome<z.infer<typeof SessionStatusPageSchema>>> =>
  ok(await tenantOf(env, caller).call("listSessionStatuses", { tenantId: caller.tenantId, ...query }));

export const listSessions = async (
  env: Env,
  caller: Caller,
  query: SessionListQuery,
): Promise<Outcome<SessionPage>> => {
  const filter: SessionFilter = { limit: query.limit };
  if (query.state !== undefined) filter.state = query.state;
  if (query.hostId !== undefined) filter.hostId = query.hostId;
  if (query.lastTurnBefore !== undefined) filter.lastTurnBefore = Date.parse(query.lastTurnBefore);
  if (query.tag !== undefined) filter.tags = query.tag;
  if (query.triggerId !== undefined) filter.triggerId = query.triggerId;
  if (query.personaId !== undefined) filter.personaId = query.personaId;
  if (query.order !== undefined) filter.order = query.order;
  if (query.startedAfter !== undefined) filter.startedAfter = Date.parse(query.startedAfter);
  if (query.startedBefore !== undefined) filter.startedBefore = Date.parse(query.startedBefore);
  if (query.title !== undefined) filter.title = query.title;
  if (query.after !== undefined) filter.after = query.after;
  if (query.search !== undefined) filter.search = query.search;
  if (query.harness !== undefined) filter.harness = query.harness;
  if (query.withTotal !== undefined) filter.withTotal = query.withTotal;
  const { sessions, nextCursor, total } = await tenantOf(env, caller).call("listSessions", {
    tenantId: caller.tenantId,
    filter,
  });
  if (sessions !== null) {
    if (query.withTotal === false) return ok(SessionPageSchema.parse({ items: sessions, nextCursor }));
    if (total === null) throw new Error("session list returned no count for a valid cursor");
    return ok(SessionPageSchema.parse({ items: sessions, nextCursor, total }));
  }
  return refuse(400, {
    code: "InvalidRequest",
    title: "No such page cursor",
    detail: `after names ${query.after}, which is not a \`<key>:<sessionId>\` cursor of a previous page`,
    fix: "Send after as the `<key>:<sessionId>` cursor of the last session of the previous page, or leave it out for the first page",
  });
};

export const refusedGoal = (session: Session, send: TurnSend): Refused | null => {
  if (send.goal === undefined) return null;
  const goalFold = GOAL_FOLDS.get(session.harness);
  if (goalFold === undefined) {
    return refuse(400, {
      code: "InvalidRequest",
      title: "The harness takes no goal",
      detail: `session ${session.sessionId} runs ${session.harness}, which takes no goal; ${[...GOAL_FOLDS.keys()].join(", ")} takes one`,
      fix: "Send the turn without goal, and state the condition in the prompt",
    });
  }
  const length = goalFold.fold(send.prompt, send.goal, GOAL_TURN_CAP).length;
  if (length <= goalFold.limit) return null;
  return refuse(400, {
    code: "InvalidRequest",
    title: "Prompt and goal too long",
    detail: `the prompt and goal make a goal message of ${length} characters, and ${session.harness} takes at most ${goalFold.limit}`,
    fix: `Shorten the prompt or the goal by ${length - goalFold.limit} characters, then send again`,
  });
};

export const sendTurn = async (
  env: Env,
  caller: Caller,
  sessionId: string,
  send: TurnSend,
  now: number,
): Promise<Outcome<Turn>> =>
  recordRefusal(env, caller, { operation: "Send", sessionId }, await sentReply(env, caller, sessionId, send, now), now);

const sentReply = async (
  env: Env,
  caller: Caller,
  sessionId: string,
  send: TurnSend,
  now: number,
): Promise<Accepted<Turn> | SendFailure> => {
  const tenant = tenantOf(env, caller);
  const { session } = await tenant.call("getSession", { tenantId: caller.tenantId, sessionId });
  if (session === null) return { kind: "NotFound", ...sessionNotFound(sessionId) };
  const goal = refusedGoal(session, send);
  if (goal !== null) return { kind: "GoalRefused", ...goal };
  const hosts = await listHostRecords(env, caller.tenantId);
  const { sent } = await tenant.call("sendTurn", {
    tenantId: caller.tenantId,
    sessionId,
    send,
    hosts,
    now,
    caller: caller.origin,
  });
  if (sent.kind === "Sent") return ok(sent.turn);
  return sendFailure(sent, sessionId, session, hosts);
};

export const sendFailure = (
  sent: Exclude<TenantResult<"sendTurn">["sent"], { kind: "Sent" }>,
  sessionId: string,
  session: Session,
  hosts: HostRecord[],
): SendFailure => {
  if (sent.kind === "Stranded") {
    if (session.state === "Queued")
      throw new Error(`session ${sessionId} is queued on no host, and its send was stranded`);
    return { kind: sent.kind, ...stranded(session, hosts, sent.missingTurnIds) };
  }
  if (sent.kind === "Unplaced")
    return { kind: sent.kind, ...unplaced(sent.hosts, "send the turn again", sent.refusal) };
  if (sent.kind === "Draining") return { kind: sent.kind, ...refuse(503, deployInProgress("send the turn again")) };
  if (sent.kind === "ReleaseUnreadable") {
    return { kind: sent.kind, ...refuse(422, releaseUnreadable(sent.detail, "send the turn again")) };
  }
  if (sent.kind === "NotFound") return { kind: sent.kind, ...sessionNotFound(sessionId) };
  if (sent.kind === "Archived") return { kind: sent.kind, ...sessionArchived(sessionId, "turns") };
  if (sent.kind === "Failed") {
    return {
      kind: sent.kind,
      ...refuse(409, {
        code: "SessionFailed",
        title: "Session failed",
        detail: `session ${sessionId} failed ${sent.reason} and takes no more turns: ${sent.detail}`,
        fix: "Archive the session and start a new session to go on",
      }),
    };
  }
  if (sent.kind === "ConnectorDisconnected") return { kind: sent.kind, ...connectorDisconnected(sent.names) };
  if (sent.kind === "SecretSetUnionRefused") return secretUnionConflict(sent);
  if (sent.kind === "Stopping") throw new Error(`session ${sessionId} refused a send as Stopping, which waits instead`);
  const owner = `the secret set of persona ${sent.personaId}`;
  if (sent.refusal.kind === "ModelUnsupported") {
    return {
      kind: sent.refusal.kind,
      ...refuse(422, credentialProblem(sent.refusal, owner, session.harness, "send again")),
    };
  }
  return {
    kind: sent.kind,
    ...credentialRefused(ExpiredCredentialRefusalSchema.parse(sent.refusal), owner, session.harness, "send again"),
  };
};

const hostSilent = (host: string, outcome: string, retry: string): Refused =>
  refuse(409, {
    code: "HostOffline",
    title: "Host gave no answer",
    detail: `host ${host} gave no answer within 3 seconds, so ${outcome}`,
    fix: `Check that tumpel-supervisor runs on that host and reaches the control plane, then ${retry}`,
  });

export const stopSession = async (
  env: Env,
  caller: Caller,
  sessionId: string,
  query: SessionStopQuery,
  now: number,
): Promise<Outcome<Session>> => {
  const tenant = tenantOf(env, caller);
  const { session } = await tenant.call("getSession", { tenantId: caller.tenantId, sessionId });
  if (session === null) return sessionNotFound(sessionId);
  if (session.state === "Archived") return sessionArchived(sessionId, "stop");
  if (!["Suspended", "Stopped", "Stopping", "Failed"].includes(session.state)) {
    const offline = await hostOffline(env, caller, session, "stop the session again");
    if (offline !== null) return offline;
  }
  const cancelledBy = query.cancelTurn === true ? (await whoamiOf(env.DB, caller)).principal.email : null;
  const { stopped } = await tenant.call("stopSession", { tenantId: caller.tenantId, sessionId, cancelledBy, now });
  if (stopped.kind === "Stopping") return ok(stopped.session);
  if (stopped.kind === "NotFound") return sessionNotFound(sessionId);
  if (stopped.kind === "Archived") return sessionArchived(sessionId, "stop");
  if (stopped.kind === "CancelUnspoken")
    return hostSilent(stopped.host, `turn ${stopped.turnId} may still run`, "stop the session again");
  return refuse(409, {
    code: "TurnInFlight",
    title: "A turn is running",
    detail: `session ${sessionId} is still running turn ${stopped.turnId}, and a stop without cancelTurn waits for no turn`,
    fix: `Wait for turn ${stopped.turnId} to finish and stop again, or stop with cancelTurn true to cancel it`,
  });
};

export const archiveSession = async (
  env: Env,
  caller: Caller,
  sessionId: string,
  now: number,
): Promise<Outcome<Session>> => {
  const tenant = tenantOf(env, caller);
  const { session } = await tenant.call("getSession", { tenantId: caller.tenantId, sessionId });
  if (session === null) return sessionNotFound(sessionId);
  const offline = await archiveHostRefusal(env, caller, session);
  if (offline !== null) return offline;
  const { archived } = await tenant.call("archiveSession", { tenantId: caller.tenantId, sessionId, now });
  return sessionArchiveOutcome(sessionId, archived);
};

const archiveHostRefusal = (env: Env, caller: Caller, session: Session): Promise<Refused | null> =>
  session.state === "Idle" || session.state === "Unknown"
    ? hostOffline(env, caller, session, "archive the session again")
    : Promise.resolve(null);

const sessionArchiveOutcome = (
  sessionId: string,
  archived: TenantResult<"archiveSession">["archived"],
): Outcome<Session> => {
  if (archived.kind === "Archived") return ok(archived.session);
  if (archived.kind === "NotFound") return sessionNotFound(sessionId);
  return refuse(409, {
    code: "SessionNotStopped",
    title: "Session not stopped",
    detail: `session ${sessionId} is ${archived.state}, and only an Idle, Suspended, Stopped or Failed session can be archived`,
    fix: `Wait until session ${sessionId} reads Idle, Suspended or Stopped, then archive again`,
  });
};

export const setSessionTags = async (
  env: Env,
  caller: Caller,
  sessionId: string,
  tags: string[],
  now: number,
): Promise<Outcome<Session>> => {
  const tenant = tenantOf(env, caller);
  const { results } = await tenant.call("setBulkSessionTags", {
    tenantId: caller.tenantId,
    sessionIds: [sessionId],
    tags,
    now,
  });
  const result = results[0];
  if (result === undefined) throw new Error(`Tag replacement omitted session ${sessionId}`);
  return sessionTagOutcome(sessionId, result.tagged);
};

const sessionTagOutcome = (
  sessionId: string,
  tagged: TenantResult<"setBulkSessionTags">["results"][number]["tagged"],
): Outcome<Session> => {
  if (tagged.kind === "Tagged") return ok(tagged.session);
  if (tagged.kind === "Archived") return sessionArchived(sessionId, "tags");
  return sessionNotFound(sessionId);
};

const bulkSessionEdit = async (
  env: Env,
  caller: Caller,
  { sessionIds, edit }: z.infer<typeof BulkSessionEditSchema>,
  now: number,
): Promise<z.infer<typeof BulkSessionEditResultSchema>> => {
  const tenant = tenantOf(env, caller);
  const { tenantId } = caller;
  if (edit.kind === "SetTags") {
    const { results } = await tenant.call("setBulkSessionTags", { tenantId, sessionIds, tags: edit.tags, now });
    return {
      results: results.map(({ sessionId, tagged }) => bulkOutcome(sessionId, sessionTagOutcome(sessionId, tagged))),
    };
  }
  const { sessions } = await tenant.call("getBulkSessions", { tenantId, sessionIds });
  const outcomes = new Map<string, Outcome<Session>>();
  const eligible = [];
  for (const session of sessions) {
    const offline = await archiveHostRefusal(env, caller, session);
    if (offline === null) eligible.push(session.sessionId);
    else outcomes.set(session.sessionId, offline);
  }
  if (eligible.length > 0) {
    const { results } = await tenant.call("archiveBulkSessions", { tenantId, sessionIds: eligible, now });
    for (const { sessionId, archived } of results) outcomes.set(sessionId, sessionArchiveOutcome(sessionId, archived));
  }
  return {
    results: [...new Set(sessionIds)].map((sessionId) =>
      bulkOutcome(sessionId, outcomes.get(sessionId) ?? sessionNotFound(sessionId)),
    ),
  };
};

const bulkOutcome = (
  sessionId: string,
  outcome: Outcome<Session>,
): z.infer<typeof BulkSessionEditResultSchema>["results"][number] =>
  outcome.ok
    ? { kind: "Edited", sessionId, session: outcome.value }
    : { kind: "Refused", sessionId, problem: outcome.problem };

export const patchSessionTags = async (
  env: Env,
  caller: Caller,
  sessionId: string,
  patch: z.infer<typeof SessionTagsPatchSchema>,
  now: number,
): Promise<Outcome<Session>> => {
  const tenant = tenantOf(env, caller);
  const { session } = await tenant.call("getSession", { tenantId: caller.tenantId, sessionId });
  if (session === null) return sessionNotFound(sessionId);
  if (session.state === "Archived") return sessionArchived(sessionId, "tags");
  const { tagged } = await tenant.call("patchSessionTags", { tenantId: caller.tenantId, sessionId, patch, now });
  if (tagged.kind === "Tagged") return ok(tagged.session);
  if (tagged.kind === "NotFound") return sessionNotFound(sessionId);
  return refuse(422, {
    code: "InvalidRequest",
    title: "Too many tags",
    detail: `session ${sessionId} would carry ${tagged.tagCount} tags, and a session carries at most ${SESSION_TAG_LIMIT}`,
    fix: `Add fewer tags or remove ${tagged.tagCount - SESSION_TAG_LIMIT} more in the same patch, then send it again`,
  });
};

const patchSession = async (
  env: Env,
  caller: Caller,
  sessionId: string,
  patch: z.infer<typeof SessionPatchSchema>,
): Promise<Outcome<Session>> => {
  const tenant = tenantOf(env, caller);
  const { patched } = await tenant.call("patchSession", { tenantId: caller.tenantId, sessionId, patch });
  if (patched.kind === "Patched") return ok(patched.session);
  if (patched.kind === "NotFound") return sessionNotFound(sessionId);
  if (patched.kind === "NotPatchable") {
    return refuse(409, {
      code: "SessionFailed",
      title: "Session failed",
      detail: `session ${sessionId} failed, so it boots no box again and its memory cannot change`,
      fix: "Start a new session with this boxMemoryMib",
    });
  }
  const retry = "change the memory again; until then the session waits with the memory it had";
  if (patched.kind === "ReleaseUnreadable") return refuse(422, releaseUnreadable(patched.detail, retry));
  return neverPlaceableProblem(patched.cause, retry);
};

export const deleteSession = async (env: Env, caller: Caller, sessionId: string): Promise<Outcome<null>> => {
  const tenant = tenantOf(env, caller);
  const { session } = await tenant.call("getSession", { tenantId: caller.tenantId, sessionId });
  if (session === null) return sessionNotFound(sessionId);
  if (session.state === "Idle" || session.state === "Unknown") {
    const offline = await hostOffline(env, caller, session, "delete the session again");
    if (offline !== null) return offline;
  }
  const { deleted } = await tenant.call("deleteSession", { tenantId: caller.tenantId, sessionId });
  if (deleted.kind === "Deleted") {
    for (const triggerId of deleted.triggerIds) await dropRoute(env.DB, caller.tenantId, triggerId);
    return ok(null);
  }
  if (deleted.kind === "NotFound") return sessionNotFound(sessionId);
  if (deleted.state === "Archived") {
    return refuse(409, {
      code: "SessionNotStopped",
      title: "Session builds a prebuild",
      detail: `session ${sessionId} is the setup session of a prebuild, and the prebuild's build log reads its transcript, so it stays while the prebuild does`,
      fix: "Offboard the repository's prebuild configuration, or wait until a newer prebuild replaces this one, then delete the session again",
    });
  }
  return refuse(409, {
    code: "SessionNotStopped",
    title: "Session not stopped",
    detail: `session ${sessionId} is ${deleted.state}, and only an Idle, Stopped, Failed or Archived session can be deleted`,
    fix: `Wait until session ${sessionId} reads Idle or Stopped, then delete again`,
  });
};

const TurnQuerySchema = pagedQuery(TurnListQuerySchema, "CreatedDescending");
const SteerQuerySchema = pagedQuery(SteerListQuerySchema, "CreatedDescending");
const StopFailureQuerySchema = pagedQuery(StopFailureListQuerySchema, "CreatedDescending");
const SnapshotQuerySchema = pagedQuery(SnapshotListQuerySchema, "CreatedDescending");
const CredentialHandoverQuerySchema = pagedQuery(CredentialHandoverListQuerySchema, "CreatedDescending");

export const listTurns = async (
  env: Env,
  caller: Caller,
  sessionId: string,
  query: z.infer<typeof TurnQuerySchema>,
): Promise<Outcome<z.infer<typeof TurnPageSchema>>> => {
  const { turns, nextCursor } = await tenantOf(env, caller).call("listTurns", {
    tenantId: caller.tenantId,
    sessionId,
    ...query,
  });
  return turns === null ? sessionNotFound(sessionId) : ok(TurnPageSchema.parse({ items: turns, nextCursor }));
};

export const getTurn = async (env: Env, caller: Caller, turnId: string): Promise<Outcome<Turn>> => {
  const { turn } = await tenantOf(env, caller).call("getTurn", { tenantId: caller.tenantId, turnId });
  return turn === null ? turnNotFound(turnId) : ok(turn);
};

export const cancelTurn = async (env: Env, caller: Caller, turnId: string, now: number): Promise<Outcome<Turn>> => {
  const cancelledBy = (await whoamiOf(env.DB, caller)).principal.email;
  const { cancelled } = await tenantOf(env, caller).call("cancelTurn", {
    tenantId: caller.tenantId,
    turnId,
    cancelledBy,
    now,
  });
  if (cancelled.kind === "Cancelled") return ok(cancelled.turn);
  if (cancelled.kind === "NotFound") return turnNotFound(turnId);
  return refuse(409, {
    code: "TurnNotWaiting",
    title: "Turn not waiting",
    detail: `turn ${turnId} is ${cancelled.state} and no longer waits behind another turn, so it cannot be cancelled`,
    fix: "Cancel only a turn that waits Offered behind another turn of its session; stop the session with cancelTurn true to end a running turn",
  });
};

export const steerTurn = async (
  env: Env,
  caller: Caller,
  turnId: string,
  prompt: string,
  now: number,
): Promise<Outcome<Steer>> => {
  const { sent } = await tenantOf(env, caller).call("steerTurn", {
    tenantId: caller.tenantId,
    turnId,
    steer: { prompt },
    now,
  });
  if (sent.kind === "Sent") return ok(sent.steer);
  if (sent.kind === "NotFound") return turnNotFound(turnId);
  if (sent.kind === "NotRunning") {
    return refuse(409, {
      code: "TurnNotRunning",
      title: "Turn not running",
      detail:
        sent.state === "Running"
          ? `the harness of turn ${turnId} is done and the turn only waits for its snapshot, so nothing reads a steer`
          : `turn ${turnId} is ${sent.state}, and only a Running turn takes a steer`,
      fix: "Send the prompt as the session's next turn instead",
    });
  }
  if (sent.kind === "HostSilent") return hostSilent(sent.host, `turn ${turnId} may not get this steer`, "steer again");
  return refuse(409, {
    code: "SteerUnsupported",
    title: "Turn takes no steer",
    detail: sent.detail,
    fix: "Send the prompt as the session's next turn instead",
  });
};

export const listSteers = async (
  env: Env,
  caller: Caller,
  turnId: string,
  query: z.infer<typeof SteerQuerySchema>,
): Promise<Outcome<z.infer<typeof SteerPageSchema>>> => {
  const { steers, nextCursor } = await tenantOf(env, caller).call("listSteers", {
    tenantId: caller.tenantId,
    turnId,
    ...query,
  });
  return steers === null ? turnNotFound(turnId) : ok(SteerPageSchema.parse({ items: steers, nextCursor }));
};

export const getTurnFailure = async (env: Env, caller: Caller, turnId: string): Promise<Outcome<TurnFailure>> => {
  const tenant = tenantOf(env, caller);
  const { failure } = await tenant.call("getTurnFailure", { tenantId: caller.tenantId, turnId });
  if (failure !== null) return ok(failure);
  const { turn } = await tenant.call("getTurn", { tenantId: caller.tenantId, turnId });
  if (turn === null) return turnNotFound(turnId);
  return refuse(404, {
    code: "NotFound",
    title: "Turn did not fail",
    detail: `turn ${turnId} is ${turn.state}, and only a Failed turn has a failure`,
    fix: `Read turn ${turnId}`,
  });
};

const readChunk = async (env: Env, storageKey: string, range: Range): Promise<TranscriptLine[]> => {
  const object = await env.STORE.get(storageKey, { range });
  if (object === null) throw new Error(`transcript chunk ${storageKey} is indexed but missing from the store`);
  return decodeLines(await object.text());
};

const linesOf = async (env: Env, cursor: TranscriptCursor): Promise<TranscriptLine[]> =>
  cursor.kind === "Lines" ? [] : readChunk(env, cursor.storageKey, cursor.range);

const COMPACT_READ_RAW_BYTES_PER_PAGE_BYTE = 8;

const compactChunks = async (
  env: Env,
  prefix: string,
  cursor: TranscriptCursor,
  turnId: string | null,
  maxBytes: number,
): Promise<StoredChunk[]> => {
  if (cursor.kind === "Lines") return [];
  const listed = await chunksFrom(env.STORE, prefix, cursor.storageKey, cursor.range.length);
  const other = turnId === null ? -1 : listed.findIndex((chunk) => chunk.turnId !== turnId);
  return chunksWithin(other === -1 ? listed : listed.slice(0, other), maxBytes * COMPACT_READ_RAW_BYTES_PER_PAGE_BYTE);
};

const COMPACT_HARNESSES = [
  ...new Set(HARNESS_CATALOG.filter((entry) => entry.compactTranscript).map((entry) => entry.harness)),
];

export const readTranscript = async (
  env: Env,
  caller: Caller,
  sessionId: string,
  query: TranscriptQuery,
  withParts: boolean,
): Promise<Outcome<TranscriptPage>> => {
  const compact = query.compact ?? false;
  const maxBytes = query.maxBytes ?? DEFAULT_PAGE_BYTES;
  const chunkLines = settingsOf(env).transcriptChunkLines;
  const limit = query.limit ?? (compact ? null : chunkLines);
  const readAfter = (after: number): Promise<TenantResult<"transcriptCursor">> =>
    tenantOf(env, caller).call("transcriptCursor", {
      tenantId: caller.tenantId,
      sessionId,
      after,
      turnId: query.turnId ?? null,
    });
  const { cursor } = await readAfter(query.after ?? 0);
  if (cursor === null) return sessionNotFound(sessionId);
  let page = emptyPage(cursor.start);
  const compactor = compact ? compactorOf(cursor.harness) : null;
  if (compact && compactor === null) {
    return refuse(422, {
      code: "InvalidRequest",
      title: "No compact form for the harness",
      detail: `session ${sessionId} runs ${cursor.harness}, whose transcript has no compact form; ${COMPACT_HARNESSES.join(", ")} have one`,
      fix: "Read the transcript without compact",
    });
  }
  if (compactor !== null) {
    const prefix = transcriptPrefix(caller.tenantId, sessionId);
    for (const chunk of await compactChunks(env, prefix, cursor, query.turnId ?? null, maxBytes)) {
      const read = await readChunk(env, chunk.storageKey, { offset: 0, length: chunk.size });
      page = pageOf(
        page,
        read.filter((line) => line.lineSeq > page.cursor),
        compactor,
        limit,
        maxBytes,
        withParts,
      );
      if (page.full) break;
    }
    return ok(transcriptPage(page, true, cursor, sessionId));
  }
  let read = cursor;
  for (;;) {
    const fetched = (await linesOf(env, read)).filter((line) => line.lineSeq > page.cursor);
    page = pageOf(page, fetched, null, limit, maxBytes);
    if (page.full || fetched.length === 0 || page.cursor >= read.lastLineSeq) {
      return ok(transcriptPage(page, false, read, sessionId));
    }
    const { cursor: next } = await readAfter(page.cursor);
    if (next === null) return sessionNotFound(sessionId);
    read = next;
  }
};

export const listStopFailures = async (
  env: Env,
  caller: Caller,
  sessionId: string,
  query: z.infer<typeof StopFailureQuerySchema>,
): Promise<Outcome<z.infer<typeof StopFailurePageSchema>>> => {
  const { failures, nextCursor } = await tenantOf(env, caller).call("listStopFailures", {
    tenantId: caller.tenantId,
    sessionId,
    ...query,
  });
  return failures === null
    ? sessionNotFound(sessionId)
    : ok(StopFailurePageSchema.parse({ items: failures, nextCursor }));
};

export const listSnapshots = async (
  env: Env,
  caller: Caller,
  sessionId: string,
  query: z.infer<typeof SnapshotQuerySchema>,
): Promise<Outcome<z.infer<typeof SnapshotPageSchema>>> => {
  const { snapshots, nextCursor } = await tenantOf(env, caller).call("listSnapshots", {
    tenantId: caller.tenantId,
    sessionId,
    ...query,
  });
  return snapshots === null
    ? sessionNotFound(sessionId)
    : ok(SnapshotPageSchema.parse({ items: snapshots, nextCursor }));
};

export const listCredentialHandovers = async (
  env: Env,
  caller: Caller,
  sessionId: string,
  query: z.infer<typeof CredentialHandoverQuerySchema>,
): Promise<Outcome<z.infer<typeof CredentialHandoverPageSchema>>> => {
  const { handovers, nextCursor } = await tenantOf(env, caller).call("listCredentialHandovers", {
    tenantId: caller.tenantId,
    sessionId,
    ...query,
  });
  return handovers === null
    ? sessionNotFound(sessionId)
    : ok(CredentialHandoverPageSchema.parse({ items: handovers, nextCursor }));
};

export const getSnapshot = async (env: Env, caller: Caller, snapshotId: string): Promise<Outcome<Snapshot>> => {
  const { snapshot } = await tenantOf(env, caller).call("getSnapshot", { tenantId: caller.tenantId, snapshotId });
  if (snapshot !== null) return ok(snapshot);
  return refuse(404, {
    code: "NotFound",
    title: "No such snapshot",
    detail: `your tenant has no stored snapshot ${snapshotId}`,
    fix: "List the session's snapshots and use one of their ids",
  });
};

const invalidQuery = (operation: string, error: z.ZodError): Response =>
  problem(400, {
    code: "InvalidRequest",
    title: "Invalid query",
    detail: `${operation} refused the query: ${issues(error)}`,
    fix: "Send query parameters that match the operation's schema in typespec",
  });

const answer = <T>(outcome: Outcome<T>): Response =>
  outcome.ok ? json(outcome.value) : problem(outcome.status, outcome.problem);

const SESSION_PATH =
  /^\/v1\/sessions\/(?<sessionId>[^/]+)(\/view|\/turns|\/transcript|\/snapshots|\/credential-handovers|\/stop-failures|\/stop|\/archive|\/tags)?$/d;
const SESSION_GETS = ["", "/view", "/turns", "/transcript", "/snapshots", "/credential-handovers", "/stop-failures"];
const SESSION_POSTS = ["/turns", "/stop", "/archive"];
const SESSION_TAG_METHODS = ["PUT", "PATCH"];
const SESSION_METHODS = ["PATCH", "DELETE"];
const FROM_ISSUE_PATH = "/v1/sessions/from-issue";
const BULK_EDIT_PATH = "/v1/sessions/bulk-edit";
const STATUSES_PATH = "/v1/session-statuses";
const TURN_PATH = /^\/v1\/turns\/(?<turnId>[^/]+)(\/failure|\/cancel|\/steers)?$/d;
const SNAPSHOT_PATH = /^\/v1\/snapshots\/(?<snapshotId>[^/]+)$/d;

type Authenticate = (request: Request, env: Env) => Promise<Caller | Response>;

export const referencedSession = async (
  env: Env,
  caller: Caller,
  segment: string,
): Promise<Outcome<{ sessionId: string; session: Session | null }>> => {
  const tooLong = malformedSessionReference("the session reference in the path is longer than 64 characters");
  if (segment.length > SESSION_SEGMENT_MAX) return tooLong;
  const raw = decodedSegment(segment);
  if (raw === null) return malformedSessionReference("the session reference in the path is not valid percent-encoding");
  const path = SessionPathSchema.safeParse({ sessionId: raw });
  if (!path.success) return tooLong;
  const named = SessionNameSchema.safeParse(raw.toLowerCase());
  if (named.success) {
    const read = await getSession(env, caller, named.data);
    return read.ok ? ok({ sessionId: read.value.sessionId, session: read.value }) : read;
  }
  if (isUuid(raw)) return ok({ sessionId: path.data.sessionId, session: null });
  return malformedSessionReference(
    "the session reference in the path is neither a session id nor a session name of two words of letters joined by one space",
  );
};

const sessionRoute = async (
  request: Request,
  url: URL,
  env: Env,
  caller: Caller,
  segment: string,
  action: string | undefined,
  withParts: boolean,
): Promise<Response> => {
  const reference = await referencedSession(env, caller, segment);
  if (!reference.ok) return answer(reference);
  const { sessionId, session } = reference.value;
  if (session !== null && action === undefined && request.method === "GET") return json(session);
  if (action === "/turns" && request.method === "POST") {
    const body = await parseBody(request, TurnSendSchema, "sessions.sendTurn");
    if (!body.ok) return body.response;
    return answer(await sendTurn(env, caller, sessionId, body.value, Date.now()));
  }
  if (action === "/stop") {
    const query = SessionStopQuerySchema.safeParse(queryOf(url, [], ["cancelTurn"]));
    if (!query.success) return invalidQuery("sessions.stop", query.error);
    return answer(await stopSession(env, caller, sessionId, query.data, Date.now()));
  }
  if (action === "/archive") return answer(await archiveSession(env, caller, sessionId, Date.now()));
  if (action === "/tags" && request.method === "PUT") {
    const body = await parseBody(request, SessionTagsSchema, "sessions.setTags");
    if (!body.ok) return body.response;
    return answer(await setSessionTags(env, caller, sessionId, body.value.tags, Date.now()));
  }
  if (action === "/tags") {
    const body = await parseBody(request, SessionTagsPatchSchema, "sessions.patchTags");
    if (!body.ok) return body.response;
    return answer(await patchSessionTags(env, caller, sessionId, body.value, Date.now()));
  }
  if (request.method === "PATCH") {
    const body = await parseBody(request, SessionPatchSchema, "sessions.patch");
    if (!body.ok) return body.response;
    return answer(await patchSession(env, caller, sessionId, body.value));
  }
  if (request.method === "DELETE") {
    const deleted = await deleteSession(env, caller, sessionId);
    return deleted.ok ? noContent() : answer(deleted);
  }
  if (action === "/view") return answer(await readSessionView(env, caller, sessionId));
  if (action === "/turns") {
    const query = listQuery(url, TurnQuerySchema, "sessions.listTurns");
    return query.ok ? answer(await listTurns(env, caller, sessionId, query.value)) : query.response;
  }
  if (action === "/snapshots") {
    const query = listQuery(url, SnapshotQuerySchema, "sessions.listSnapshots");
    return query.ok ? answer(await listSnapshots(env, caller, sessionId, query.value)) : query.response;
  }
  if (action === "/credential-handovers") {
    const query = listQuery(url, CredentialHandoverQuerySchema, "sessions.listCredentialHandovers");
    return query.ok ? answer(await listCredentialHandovers(env, caller, sessionId, query.value)) : query.response;
  }
  if (action === "/stop-failures") {
    const query = listQuery(url, StopFailureQuerySchema, "sessions.listStopFailures");
    return query.ok ? answer(await listStopFailures(env, caller, sessionId, query.value)) : query.response;
  }
  if (action === "/transcript") {
    const query = TranscriptQuerySchema.safeParse(queryOf(url, ["after", "limit", "maxBytes"], ["compact"]));
    if (!query.success) return invalidQuery("sessions.readTranscript", query.error);
    return answer(await readTranscript(env, caller, sessionId, query.data, withParts));
  }
  return answer(await getSession(env, caller, sessionId));
};

export const handleSessions = async (
  request: Request,
  url: URL,
  env: Env,
  authenticate: Authenticate,
  withParts: boolean,
): Promise<Response | null> => {
  const { pathname } = url;
  const session = SESSION_PATH.exec(pathname);
  const turn = TURN_PATH.exec(pathname);
  const snapshot = SNAPSHOT_PATH.exec(pathname);
  const posting = request.method === "POST";
  const editing = posting && (pathname === FROM_ISSUE_PATH || pathname === BULK_EDIT_PATH);
  const routed =
    editing ||
    (pathname === "/v1/sessions" && (posting || request.method === "GET")) ||
    (pathname === STATUSES_PATH && request.method === "GET") ||
    (session !== null &&
      (posting ? SESSION_POSTS : request.method === "GET" ? SESSION_GETS : []).includes(session[2] ?? "")) ||
    (session?.[2] === "/tags" && SESSION_TAG_METHODS.includes(request.method)) ||
    (session !== null && SESSION_METHODS.includes(request.method) && session[2] === undefined) ||
    (turn !== null &&
      (posting ? ["/cancel", "/steers"].includes(turn[2] ?? "") : request.method === "GET" && turn[2] !== "/cancel")) ||
    (snapshot !== null && request.method === "GET");
  if (!routed) return null;
  nameCall(env, request, editing ? null : (session ?? turn ?? snapshot));
  const caller = await authenticate(request, env);
  if (caller instanceof Response) return caller;
  if (pathname === BULK_EDIT_PATH && posting) {
    const body = await parseBody(request, BulkSessionEditSchema, "sessions.bulkEdit");
    if (!body.ok) return body.response;
    return json(await bulkSessionEdit(env, caller, body.value, Date.now()));
  }
  if (pathname === FROM_ISSUE_PATH) {
    const body = await parseBody(request, SessionStartFromIssueSchema, "sessions.startFromIssue");
    if (!body.ok) return body.response;
    return answer(await startSessionFromIssue(env, caller, body.value, url.origin, Date.now()));
  }
  if (pathname === "/v1/sessions" && posting) {
    const body = await parseBody(request, SessionStartSchema, "sessions.start");
    if (!body.ok) return body.response;
    return answer(await startSession(env, caller, body.value, url.origin, Date.now()));
  }
  if (pathname === "/v1/sessions") {
    const tag = url.searchParams.getAll("tag");
    const query = SessionListQueryWithLegacyFilters.safeParse({
      ...queryOf(url, ["limit"], ["withTotal"]),
      ...(tag.length > 0 ? { tag } : {}),
    });
    if (!query.success) return invalidQuery("sessions.list", query.error);
    return answer(await listSessions(env, caller, query.data));
  }
  if (pathname === STATUSES_PATH) {
    const query = listQuery(url, PagedSessionStatusQuerySchema, "sessionStatuses.list", { lists: ["tag"] });
    return query.ok ? answer(await listSessionStatuses(env, caller, query.value)) : query.response;
  }
  if (session?.[1] !== undefined) {
    return sessionRoute(request, url, env, caller, session[1], session[2], withParts);
  }
  if (turn?.[1] !== undefined) {
    const raw = decodeURIComponent(turn[1]);
    const path = TurnPathSchema.safeParse({ turnId: raw });
    if (!path.success) return answer(turnNotFound(raw));
    if (turn[2] === "/cancel") return answer(await cancelTurn(env, caller, path.data.turnId, Date.now()));
    if (turn[2] === "/failure") return answer(await getTurnFailure(env, caller, path.data.turnId));
    if (turn[2] === "/steers" && posting) {
      const body = await parseBody(request, SteerCreateSchema, "turns.steer");
      if (!body.ok) return body.response;
      return answer(await steerTurn(env, caller, path.data.turnId, body.value.prompt, Date.now()));
    }
    if (turn[2] === "/steers") {
      const query = listQuery(url, SteerQuerySchema, "turns.listSteers");
      return query.ok ? answer(await listSteers(env, caller, path.data.turnId, query.value)) : query.response;
    }
    return answer(await getTurn(env, caller, path.data.turnId));
  }
  return answer(await getSnapshot(env, caller, decodeURIComponent(snapshot?.[1] ?? "")));
};
