import {
  BoxDiskLimit,
  BoxMemoryLimit,
  HostMessageSchema,
  HostReportSchema,
  MetricBatchSchema,
  type PersonaPatchChangeSchema,
  type RecordSendRefusalResultSchema,
  type RecordStartRefusalResultSchema,
  type SecretSetCreateSchema,
  type SecretSetPatchSchema,
  SecretSetSchema,
  type SecretSetUpdateSchema,
  type TriggerLimitScopeSchema,
} from "@tumpel/schemas";
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  getTableColumns,
  getTableName,
  gt,
  lt,
  max,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { backoff, errorOf } from "./backoff.ts";
import { turnFailureDetail } from "./bounded-detail.ts";
import { causeOf } from "./channel/failure.ts";
import { diskFreeOf, SIGNED_CHANNEL_PROTOCOL, type TurnReady } from "./channel/protocol.ts";
import {
  idOf,
  type LimitClient,
  passOf,
  type RateUse,
  type SoftLimitPass,
  settled,
  unused,
  useRate,
} from "./client-rate.ts";
import type { ConfigWrite } from "./configs.ts";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { dropTable, inJsonList, rowId, sqliteMaster } from "./db/values.ts";
import { migrateDurableObject } from "./durable-migrate";
import { seal, unseal } from "./envelope.ts";
import {
  acceptEventSocket,
  deliverEvents,
  eventCursorExpired,
  readEventPages,
  readEventSubscription,
  reconnectFollowers,
  sendReady,
} from "./event-sockets.ts";
import { type GitHubUser, REPOSITORY_TOKEN } from "./github.ts";
import type { HarnessCatalogEntry } from "./harness-catalog.ts";
import { HostTelemetry } from "./host-telemetry.ts";
import { type Outcome, storeHostVersions } from "./hosts.ts";
import { problem } from "./http.ts";
import { newId } from "./id.ts";
import type { Env } from "./index";
import { type LegacyMember, legacyMembers, type PlaintextRow } from "./legacy-secrets.ts";
import {
  LIMIT_OF,
  LIMITS_MAX_AGE_MS,
  type LimitsInForce,
  type LimitsProfile,
  limitsInForce,
  oldProfileOf,
  type RateLimit,
  type RateLimitKind,
  readStoredLimits,
  type TenantLimitsView,
} from "./limits.ts";
import { meteredState } from "./metered-state.ts";
import { writeRateRefused } from "./metrics-sink.ts";
import {
  type CopyTurn,
  endedAfter,
  type OldTurn,
  type OldTurns,
  oldTurnAfter,
  RANGES,
  rangeOf,
} from "./old-transcripts.ts";
import { labelRows, reportingRows } from "./operation-rows.ts";
import { absentKey, keyset, NAMED_ORDER, orderedBy, PAGE_LIMIT, pageOf, searched } from "./paging.ts";
import { type StoredFile, type StoredPersona, StoredPersonaSchema } from "./persona-files";
import { readPrompts } from "./prompt-answers.ts";
import type { PromptText } from "./prompts.ts";
import type { AdmissionRefused } from "./rate-limit.ts";
import { dueWakes, retryWake, storeWake, takeWake, wakePrompt } from "./rate-limit-wake.ts";
import {
  type Boot,
  closeRun,
  type Digest,
  digestStorage,
  dropRehearsal,
  exportRun,
  type Preflight,
  preflight,
  type ReadOutcome,
  type RecoveryFault,
  type RunPhase,
  readPart,
  readRuns,
  recoveryBoot,
  recoveryConfig,
  recoveryEnabled,
  rollForward,
  type StartedRun,
  type StartOutcome,
  seedRehearsal,
  startRun,
} from "./recovery.ts";
import {
  legacySetsDetail,
  type MemberUpdate,
  memberWith,
  type PersonaSecretRead,
  type PlannedMember,
  planUpdate,
  resolveSecretUnion,
  type SecretSetBinding,
  type SecretSetKeysRead,
  secretSetIdsOf,
  storedKeys,
  type UnreadableSecretSet,
} from "./secret-members.ts";
import { DEFAULT_SECRET_SET_ORDER, secretSetCursor } from "./secret-set-list.ts";
import { queueSnapshotDeletions, type SnapshotDeletionMessage } from "./session-archive.ts";
import {
  type LifecycleTimeouts,
  tenantTimeouts,
  writePersonaTimeouts,
  writeTenantTimeouts,
} from "./session-lifecycle.ts";
import { checkStart, refusalCode, sendFailure, startRefusal, stranded, unplaced } from "./sessions.ts";
import { subscriptionSettingsOf, writeSubscriptionSettings } from "./subscription-settings.ts";
import {
  recordSupervisorUpdate,
  type SupervisorUpdateMessage,
  type SupervisorUpdates,
  supervisorUpdatesByHost,
} from "./supervisor-updates";
import {
  armLaterTenantAlarm,
  armTenantAlarm,
  epochMillis,
  PLATFORM_ALARM_RETRY_LIMIT,
  ringTenantAlarm,
} from "./tenant-alarm.ts";
import {
  serveTenantRequest,
  type TenantHandlers,
  type TenantInput,
  type TenantLimitRefusal,
  type TenantRequest,
  type TenantResponse,
  type TenantResult,
  tenantApi,
} from "./tenant-api.ts";
import { type Ring, tryAgainLater } from "./tenant-due.ts";
import { eventCursor, type ListEventsInput, type Listed, latestSignals, listEvents } from "./tenant-events.ts";
import { openOrdersOf, serveHost, storeHostMessage } from "./tenant-hosts.ts";
import type { Question } from "./tenant-line.ts";
import { TENANT_MIGRATIONS } from "./tenant-migrations";
import {
  memberRows,
  SESSION_TAG_LIMIT,
  type SendRefusedBy,
  type SentBy,
  type SessionDeleted,
  sealContext,
  type TurnSend,
} from "./tenant-sessions";
import { TenantSmartSubscriptions } from "./tenant-smart-subscriptions.ts";
import type { Trigger, TriggerRouteDelta } from "./tenant-triggers.ts";
import { SEND_TIMEOUT_MS, WorkUnsent, workUnsent } from "./tenant-work.ts";
import { groupTurnMemory, listTurnMemory, recordTurnMemory } from "./turn-memory.ts";
import { splitTurnMemory } from "./turn-memory-metrics.ts";
import { type DueResend, dueResends, pendingResend, retryResend, takeResend } from "./turn-resend.ts";
import { uniquely } from "./unique-write.ts";
import { type SavedCounter, UsageMeter } from "./usage-meter.ts";
import { webhookSenderName } from "./webhook-sender.ts";
import { within } from "./within.ts";
import type {
  DueWork,
  HostDoor,
  HostMessageResult,
  HostReportResult,
  Judgement,
  JudgeTurn,
  JudgingFailed,
  NothingToDo,
  OutsideCall,
  OutsideCallEnd,
  OutsideWork,
  RecordMetrics,
  TenantHosts,
  TenantWork,
  Verdicts,
  WakeSubscription,
} from "./work.ts";

export type PersonaWrite = TenantInput<"createPersona">["persona"];
export type PersonaChange = TenantInput<"updatePersona">["persona"];
type PersonaWriteRefusal = Extract<NonNullable<TenantResult<"createPersona">["written"]>, { reason: string }>;
type RequestCaller = TenantInput<"createSecretSet">["caller"];
export type SecretSet = z.infer<typeof SecretSetSchema>;
export type SecretSetWrite = z.infer<typeof SecretSetCreateSchema>;
export type SecretSetChange = z.infer<typeof SecretSetUpdateSchema>;
export type PersonaPatch = z.infer<typeof PersonaPatchChangeSchema>;
export type SecretSetPatch = z.infer<typeof SecretSetPatchSchema>;

export type ConfigApplied = TenantResult<"applyConfig">["applied"];

const sealedOf = (sealed: Map<string, SealedMember[]>, secretSetId: string): SealedMember[] => {
  const members = sealed.get(secretSetId);
  if (members === undefined) throw new Error(`secret set ${secretSetId} reached the config write unsealed`);
  return members;
};

export type SecretSetDeleted = TenantResult<"deleteSecretSet">["deleted"];

export type SecretSetRead = { kind: "Found"; secretSet: SecretSet } | { kind: "NotFound" } | UnreadableSecretSet;

export type SecretSetUpdated =
  | { kind: "Updated"; secretSet: SecretSet }
  | { kind: "SetNotFound" }
  | { kind: "Conflict"; constraint: string }
  | { kind: "NoStoredValue"; name: string; source: string }
  | { kind: "UncheckedToken"; source: string };

export type SecretMemberSet = TenantResult<"setSecretMember">["set"];

export type SecretMemberRemoved = TenantResult<"removeSecretMember">["removed"];

export type PersonaDeleted =
  | { kind: "Deleted" }
  | { kind: "NotFound" }
  | { kind: "InUse"; sessions: string[] }
  | { kind: "InCrew"; crews: string[] };

type SecretMember = SecretSetWrite["secrets"][number];

type SealedMember = { member: MemberUpdate; sealed: string; kept?: { updatedAt: number; revision: number } };

const DEFAULT_PERSONA = { name: "Default", harness: "ClaudeCode" } as const;
const DEFAULT_SECRET_SET = "Default";
const DUE_SEND_RETRIES = 10;
const DUE_SEND_RETRY_BASE_MS = 30_000;

type DueSend = {
  sender: SentBy;
  attempts: number;
  ring: Ring | undefined;
  take: () => boolean;
  retry: (at: string) => void;
  sendFailed?: (error: unknown) => void;
};

type PersonaRow = typeof tenantSchema.personas.$inferSelect & { maxIdleSeconds: number | null };

const PERSONA_ORDER = { ...NAMED_ORDER, Harness: "harness", LastUsed: "lastUsedAt" } as const;
const SECRET_SET_ORDER = { ...NAMED_ORDER, Expires: "expiresAt" } as const;

const sameList = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((each, index) => each === right[index]);

const toPersona = (
  row: PersonaRow,
  files: StoredPersona["files"],
  connectorIds: string[],
  secretSetIds: string[],
  toolIds: string[],
  lifecycle: Pick<StoredPersona, "sessionLifecycle" | "resolvedSessionLifecycle">,
): StoredPersona =>
  StoredPersonaSchema.parse({
    ...lifecycle,
    connectorIds,
    toolIds,
    maxIdleSeconds: row.maxIdleSeconds ?? undefined,
    personaId: row.personaId,
    tenantId: row.tenantId,
    name: row.name,
    harness: row.harness,
    secretSetId: secretSetIds[0],
    secretSetIds,
    boxMemoryMib: row.boxMemoryMib,
    boxDiskMib: row.boxDiskMib,
    boxRetention: row.boxRetention,
    tumpelMcp: row.tumpelMcp === 1,
    files,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

type SecretSetRow = typeof tenantSchema.secretSets.$inferSelect;

const USAGE_KEY = "usage";
const COPYING_KEY = "copyingOldTurns";
const GIVEN_UP = "givenUpCopy/";
const copyingKey = (turn: Pick<OldTurn, "turnId"> | null): string =>
  turn === null ? COPYING_KEY : `${COPYING_KEY}/${rangeOf(turn.turnId)}`;
const RESET_INTERVAL_MS = 5_000;
const FromHostSchema = z.object({ hostId: z.string() });

type ClientRate = { kind: RateLimitKind; client: LimitClient; use: RateUse };
type RatedCall = Pick<TenantInput<"admit">, "call" | "kind" | "budgets" | "now">;

export class Tenant extends TenantSmartSubscriptions implements TenantWork, TenantHosts, OldTurns {
  private readonly cursors: { readonly rowsRead: number; readonly rowsWritten: number }[];
  private readonly tenantDb: DurableDb<typeof tenantSchema>;
  private savedUsage: SavedCounter[] = [];
  private inForce: { limits: LimitsInForce; meter: UsageMeter; readAt: number } | null = null;
  private limitsRead: Promise<void> = Promise.resolve();
  private staleRead: Promise<void> | null = null;
  private readonly clientRates = new Map<string, ClientRate>();
  private readonly startedAt = Date.now();
  private readonly greetings = new Map<string, string>();
  private readonly telemetry = new HostTelemetry(this.env, this.ctx.storage, { getByName: () => this });
  private readonly opened: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    const cursors: { readonly rowsRead: number; readonly rowsWritten: number }[] = [];
    super(ctx, env);
    this.ctx = meteredState(this.ctx, cursors);
    this.tenantDb = durableDb(this.ctx.storage, tenantSchema);
    this.cursors = cursors;
    this.opened = this.ctx.blockConcurrencyWhile(async () => {
      const boot = await this.recoveryOpens();
      if (this.recoveryHeld) return;
      await migrateDurableObject(this.ctx.storage, TENANT_MIGRATIONS);
      await this.holdDataKey();
      await this.sealPlaintext();
      reconnectFollowers(this.ctx.getWebSockets());
      this.savedUsage = (await this.ctx.storage.get<SavedCounter[]>(USAGE_KEY)) ?? [];
      if (boot.kind === "Finished" || !this.clock.handedOverBy(this.env.CF_VERSION_METADATA.id)) this.handOverAll();
      await this.armAlarm();
      if (boot.kind !== "Finished") return;
      await ringTenantAlarm(this.ctx.storage, Date.now());
      await closeRun(this.ctx.storage, this.env.STORE, boot.run);
    });
  }

  async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    await this.opened;
    if (this.recoveryHeld) return;
    await reportingRows(this.env, this.tenantName(), { operation: "alarm" }, () => this.runAlarm(alarmInfo));
  }

  private async runAlarm(alarmInfo: AlarmInvocationInfo | undefined): Promise<void> {
    const tenantId = this.tenantName();
    const now = Date.now();
    if (alarmInfo?.retryCount === PLATFORM_ALARM_RETRY_LIMIT)
      await armLaterTenantAlarm(this.ctx.storage, [...this.sessionDueTimes(), ...this.clock.untoldTimes()], now);
    await this.takeDueSteps(tenantId, now);
    await this.revokeDue(tenantId, now);
    await this.resendDue(tenantId, now);
    await this.wakeDue(tenantId, now);
    this.expireSubscriptions(now);
    this.expireQueuedSubscriptions(now);
    if (!this.clock.keepsHostless()) {
      await this.fireDueSchedules(tenantId, now, (trigger) => this.checkTriggerStart(tenantId, trigger, now));
      await this.takeDueKeyReads(tenantId, now);
    }
    this.takeLifecycleAlarmDirty();
    this.takePushDirty();
    this.ctx.waitUntil(this.deliverPushes(tenantId));
    await this.finish();
    await queueSnapshotDeletions(this.ctx.storage, this.env.SESSION_ARCHIVE, tenantId, Date.now());
    await this.armAlarm();
  }

  private checkTriggerStart(tenantId: string, trigger: Trigger, now: number): Outcome<HarnessCatalogEntry> {
    return checkStart({
      personaId: trigger.personaId,
      union: this.#readPersonaSecretKeys({ tenantId, personaId: trigger.personaId }),
      model: trigger.model ?? null,
      operation: "triggers.fire",
      now,
    });
  }

  private async resendDue(tenantId: string, now: number, ring?: Ring): Promise<void> {
    const due = dueResends(this.records, this.sessionsOfRing(ring?.only), new Date(now).toISOString());
    if (due.length === 0) return;
    let hosts: Promise<TenantInput<"sendTurn">["hosts"]> | undefined;
    for (const resend of due) {
      if (!pendingResend(this.records, resend.turn) || this.deliverAgain(resend.turn, now)) continue;
      await this.armAlarm(resend.turn.turnId);
      hosts ??= this.hostRecords(tenantId);
      const sendFailed = (error: unknown): void => {
        if (ring === undefined || ring.lastTry) this.resendFailed(resend, error);
      };
      await Promise.all([hosts, this.textOf(resend.turn)]).then(
        ([records, send]) => this.resend(tenantId, resend, send, records, now, sendFailed, ring),
        (error: unknown) => {
          sendFailed(error);
          throw error;
        },
      );
    }
  }

  private resendFailed({ turn }: DueResend, error: unknown): void {
    this.records.transaction(() => {
      if (!takeResend(this.records, turn)) return;
      const { failure } = turn.details;
      if (failure === undefined) throw new Error(`turn ${turn.turnId} waited for its resend without a failure`);
      const detail = turnFailureDetail(`the resend failed: ${errorOf(error).message}`);
      this.records.updateTurn(turn.turnId, { details: { failure: { ...failure, detail } } });
    });
  }

  private async resend(
    tenantId: string,
    resend: DueResend,
    send: PromptText,
    hosts: TenantInput<"sendTurn">["hosts"],
    now: number,
    sendFailed: (error: unknown) => void,
    ring: Ring | undefined,
  ): Promise<void> {
    const { turn, attempts } = resend;
    const { sender, caller } = this.resentBy(turn);
    await this.sendDue(tenantId, turn.sessionId, send, caller, hosts, now, {
      sender,
      attempts,
      ring,
      take: () => takeResend(this.records, turn),
      retry: (at) => retryResend(this.records, resend, at),
      sendFailed,
    });
  }

  private async wakeDue(tenantId: string, now: number, ring?: Ring): Promise<void> {
    const due = dueWakes(this.sessionsOfRing(ring?.only), new Date(now).toISOString());
    if (due.length === 0) return;
    const hosts = await this.hostRecords(tenantId);
    for (const wake of due) {
      const caller = { kind: "Person" as const, principalId: wake.principalId };
      const send = { prompt: wakePrompt(wake) };
      await this.sendDue(tenantId, wake.sessionId, send, caller, hosts, now, {
        sender: { kind: "ControlPlane" },
        attempts: wake.attempts,
        ring,
        take: () => takeWake(this.records, wake),
        retry: (at) => retryWake(this.records, wake, at),
      });
    }
  }

  private async sendDue(
    tenantId: string,
    sessionId: string,
    send: TurnSend,
    caller: TenantInput<"sendTurn">["caller"],
    hosts: TenantInput<"sendTurn">["hosts"],
    now: number,
    due: DueSend,
  ): Promise<void> {
    const record = this.sendRefused(caller, hosts, now, due.take);
    const sendFailed = due.sendFailed;
    let recording = false;
    const attempting = this.sendTurn(
      tenantId,
      sessionId,
      send,
      due.sender,
      hosts,
      now,
      () => (due.take() ? null : { kind: "NotFound" }),
      (launch, session, refusal) => {
        tryAgainLater(due.ring, refusal);
        recording = true;
        record(launch, session, refusal);
      },
    );
    const sent =
      sendFailed === undefined
        ? await attempting
        : await attempting.catch((error: unknown) => {
            if (!recording) sendFailed(error);
            throw error;
          });
    if (sent.kind === "Sent" || sent.kind === "Stranded" || sent.kind === "Unplaced") return;
    tryAgainLater(due.ring, sent);
    if (sent.kind === "Draining" && due.ring === undefined && due.attempts < DUE_SEND_RETRIES) {
      due.retry(new Date(now + backoff(DUE_SEND_RETRY_BASE_MS, due.attempts)).toISOString());
      await this.armAlarm();
      return;
    }
    const session = await this.readSession(tenantId, sessionId);
    if (session === null) {
      due.take();
      return;
    }
    const failure = sendFailure(sent, sessionId, session, hosts);
    const code = refusalCode(failure) ?? "ImageNotReleased";
    await this.recordSendRefusal(
      {
        tenantId,
        caller,
        sessionId,
        now,
        refusal: startRefusal(code, failure.problem.detail),
      },
      due.take,
    );
  }

  private async settleLimits(): Promise<void> {
    if (this.inForce !== null && Date.now() - this.inForce.readAt < LIMITS_MAX_AGE_MS) return;
    this.staleRead ??= this.readLimits()
      .catch((error: unknown) => {
        if (this.inForce === null) throw error;
        console.error(`tenant ${this.tenantName()} keeps its limits for a minute, because reading them failed`, error);
        this.inForce = { ...this.inForce, readAt: Date.now() };
      })
      .finally(() => {
        this.staleRead = null;
      });
    await this.staleRead;
  }

  private readLimits(): Promise<void> {
    const read = this.limitsRead.then(() => this.loadLimits());
    this.limitsRead = read.catch(() => undefined);
    return read;
  }

  private async loadLimits(): Promise<void> {
    const readAt = Date.now();
    const limits = limitsInForce(await readStoredLimits(this.env.DB, this.tenantName()));
    const now = Date.now();
    this.settleClients(now);
    const meter = this.inForce?.meter ?? new UsageMeter(this.savedUsage, this.cursors);
    meter.rebudget(limits.tier, limits.limits.usage, now);
    this.inForce = { limits, meter, readAt };
  }

  private settleClients(now: number): void {
    for (const [key, rate] of this.clientRates) {
      const use = settled(this.limitOf(rate.kind), rate.use, now);
      if (use === null) this.clientRates.delete(key);
      else this.clientRates.set(key, { ...rate, use });
    }
  }

  private limitsNow(): { limits: LimitsInForce; meter: UsageMeter } {
    if (this.inForce === null) throw new Error(`tenant ${this.tenantName()} serves a call before it read its limits`);
    return this.inForce;
  }

  protected override limitsProfile(): LimitsProfile {
    return this.limitsNow().limits.limits;
  }

  private limitOf(kind: RateLimitKind): RateLimit {
    return this.limitsProfile()[LIMIT_OF[kind]];
  }

  private async admit({ sender, ...rated }: TenantInput<"admit">): Promise<TenantResult<"admit"> | TenantLimitRefusal> {
    if (sender.kind !== "Turn") return (await this.admitClient(sender, rated)) ?? { kind: "Admitted" };
    const turn = this.records.turn(sender.turnId);
    if (turn === null) return { kind: "Admitted" };
    const { sessionId, turnId } = turn;
    const refused = await this.admitClient({ kind: "Session", sessionId }, rated);
    if (refused === null) return { kind: "Admitted" };
    if ("retryAt" in refused && rated.kind === "Writes") {
      storeWake(this.records, { sessionId, turnId, action: rated.call }, rated.now, refused.retryAt);
      await this.armAlarm();
    }
    return refused;
  }

  protected override admitDelivery(
    source: string,
    call: string,
    now: number,
  ): Promise<AdmissionRefused | TenantLimitRefusal | null> {
    return this.admitClient({ kind: "Webhook", source }, { call, kind: "WebhookDeliveries", budgets: "All", now });
  }

  private async admitClient(
    client: LimitClient,
    { call, kind, budgets, now }: RatedCall,
  ): Promise<AdmissionRefused | TenantLimitRefusal | null> {
    const limit = this.limitOf(kind);
    const key = `${kind} ${client.kind} ${idOf(client)}`;
    const { use, signals, retryAt } = useRate(limit, this.clientRates.get(key)?.use ?? unused(now), call, now);
    const spent = retryAt === null ? this.limitsNow().meter.spent(budgets, now) : null;
    if (spent !== null) return spent;
    this.clientRates.set(key, { kind, client, use });
    if (signals) {
      this.recordSoftLimitPass(passOf(kind, limit, client, use), now);
      this.clientRates.set(key, { kind, client, use: { ...use, signalled: true } });
    }
    if (retryAt === null) {
      await this.meterUsage(kind);
      return null;
    }
    writeRateRefused(this.env, this.tenantName(), kind, client.kind, now);
    return { kind: "Refused", client, limit: kind, hard: limit.hard, retryAt: new Date(retryAt).toISOString() };
  }

  private countWakeRefused(
    { scope }: { scope: z.infer<typeof TriggerLimitScopeSchema> },
    { kind }: TenantInput<"setWakeTriggers">["caller"],
    now: number,
  ): void {
    const clientKind = kind === "Turn" ? "Session" : "Person";
    writeRateRefused(this.env, this.tenantName(), `WakeTriggersPer${scope}`, clientKind, now);
  }

  private recordSoftLimitPass(pass: SoftLimitPass, now: number): void {
    const client = pass.most?.client;
    const session = client?.kind === "Session" ? { sessionId: client.sessionId } : {};
    this.records.transaction(() => this.appendEvent({ event: "SoftLimitPassed", ...session, ...pass }, now));
  }

  private recordStartRefusal({
    caller,
    requestedTags,
    refusal,
    personaId,
    model,
    now,
  }: TenantInput<"recordStartRefusal">): z.infer<typeof RecordStartRefusalResultSchema> {
    const crewTags = this.startTags(caller, requestedTags);
    if (crewTags.length > SESSION_TAG_LIMIT) return { kind: "TagsOverLimit", tagCount: crewTags.length };
    this.recordRefused(
      { event: "StartRefused", operation: "Start", refusal, personaId, model, caller, crewTags },
      null,
      now,
    );
    return { kind: "Recorded" };
  }

  private sendRefused(
    caller: TenantInput<"sendTurn">["caller"],
    hosts: TenantInput<"sendTurn">["hosts"],
    now: number,
    take?: () => boolean,
  ): SendRefusedBy {
    return (launch, session, refused) => {
      const record = ({ code, detail }: { code: Parameters<typeof startRefusal>[0]; detail: string }): void => {
        const crewTags = this.records.presentSession(session.session_id).details.tags;
        const { persona_id: personaId } = session;
        const model = this.calledModel(session.session_id);
        const refusal = startRefusal(code, detail);
        this.recordRefused(
          { event: "StartRefused", operation: "Send", refusal, personaId, model, caller, crewTags },
          launch,
          now,
          take,
        );
      };
      if (refused.kind === "Unplaced")
        return record(unplaced(refused.hosts, "send the turn again", refused.refusal).problem);
      if (!("hostId" in launch))
        throw new Error(`stranded send of session ${session.session_id} came without its host`);
      record(stranded({ sessionId: session.session_id, hostId: launch.hostId }, hosts, refused.missingTurnIds).problem);
    };
  }

  private async recordSendRefusal(
    { tenantId, refusal, caller, sessionId, now }: TenantInput<"recordSendRefusal">,
    take?: () => boolean,
  ): Promise<z.infer<typeof RecordSendRefusalResultSchema>> {
    const session = await this.readSession(tenantId, sessionId);
    if (session === null) {
      take?.();
      return { kind: "NotFound" };
    }
    const { personaId, tags: crewTags } = session;
    const model = this.calledModel(sessionId);
    this.recordRefused(
      { event: "StartRefused", operation: "Send", refusal, personaId, model, caller, crewTags },
      null,
      now,
      take,
    );
    return { kind: "Recorded" };
  }

  private limitsView(): TenantLimitsView {
    const { limits, own, source } = this.limitsNow().limits;
    return {
      source,
      profile: oldProfileOf(limits),
      limits,
      ...(own === null ? {} : { own }),
      signals: latestSignals(this.records, this.tenantName()),
    };
  }

  private async meterUsage(admitted: RateLimitKind | null): Promise<void> {
    const { meter } = this.limitsNow();
    const now = Date.now();
    for (const signal of meter.count(admitted, now)) {
      if (signal.event === "UsageLimitReached") {
        console.error(
          `UsageLimitReached: tenant ${this.tenantName()} on the ${signal.tier} tier spent its limit of ${signal.limit} ${signal.measure} per ${signal.window.toLowerCase()}; it is refused until ${signal.resetsAt}`,
        );
      }
      this.recordEvent(signal, now);
    }
    const saved = meter.saveDue(now);
    if (saved !== null) await this.ctx.storage.put(USAGE_KEY, saved);
  }

  private recoveryHeld = false;

  private recoveryOn(): boolean {
    const tenantId = this.ctx.id.name;
    return tenantId !== undefined && recoveryEnabled(recoveryConfig(this.env.TUMPEL_RECOVERY), tenantId);
  }

  private async recoveryOpens(): Promise<Boot> {
    if (!this.recoveryOn()) return { kind: "NoRun" };
    const boot = await recoveryBoot(this.ctx.storage, this.env.STORE, this.tenantName());
    if (boot.kind === "RestartIntoSaved")
      this.ctx.abort(`recovery ${boot.run.runId} stopped before its export; restarting into its saved bookmark`);
    this.recoveryHeld = boot.kind === "HeldAtRestore" || boot.kind === "ExportAtRestore";
    if (boot.kind === "ExportAtRestore") this.ctx.waitUntil(this.exportAndReturn(boot.run));
    return boot;
  }

  private async exportAndReturn(run: StartedRun): Promise<void> {
    const outcome = await Promise.resolve()
      .then(() => this.dataKey())
      .then((dataKey) => exportRun(this.ctx.storage, this.env.STORE, run, dataKey))
      .then(
        () => "exported",
        (error: unknown) => `did not finish its export: ${error}`,
      );
    this.ctx.abort(`recovery ${run.runId} ${outcome}; restarting into its saved bookmark`);
  }

  private heldRefusal(): Error | null {
    return this.recoveryHeld
      ? Object.assign(
          new Error(
            `tenant ${this.tenantName()} is held at the recovery restore point; only the recovery modes Status, Read and RollForward run until the tenant is back`,
          ),
          { retryable: true },
        )
      : null;
  }

  private async recoveryRefused(): Promise<void> {
    await this.opened;
    if (!this.recoveryOn()) throw new Error(`recovery is not enabled for tenant ${this.tenantName()}`);
  }

  async recoveryPreflight(at: string): Promise<Preflight> {
    await this.recoveryWriteRefused();
    return preflight(this.ctx.storage, this.env.STORE, this.tenantName(), at, new Date());
  }

  async recoveryStatus(): Promise<{ held: boolean; currentBookmark: string; digest: Digest | null; runs: RunPhase[] }> {
    await this.recoveryRefused();
    return {
      held: this.recoveryHeld,
      currentBookmark: await this.ctx.storage.getCurrentBookmark(),
      digest: this.recoveryHeld ? null : await digestStorage(this.ctx.storage),
      runs: await readRuns(this.env.STORE, this.tenantName()),
    };
  }

  async recoveryStart(at: string, fault: RecoveryFault): Promise<StartOutcome> {
    await this.recoveryWriteRefused();
    if (fault !== "None") await this.rehearsalOnly();
    const outcome = await this.ctx.blockConcurrencyWhile(() =>
      startRun(this.ctx.storage, this.env.STORE, this.tenantName(), at, fault, new Date()),
    );
    if (outcome.ok) this.restartSoon(`recovery ${outcome.started.runId} restarting into ${outcome.started.at}`);
    return outcome;
  }

  async recoveryRollForward(runId: string): Promise<StartedRun> {
    await this.recoveryRefused();
    const started = await rollForward(this.ctx.storage, this.env.STORE, this.tenantName(), runId);
    this.restartSoon(`recovery ${runId} rolling forward to its saved bookmark`);
    return started;
  }

  async recoveryRead(at: string, runId: string, part: string): Promise<ReadOutcome> {
    await this.recoveryRefused();
    return readPart(this.env.STORE, { tenantId: this.tenantName(), at, runId }, part, await this.dataKey());
  }

  async recoveryRehearsalSeed(rows: number): Promise<Record<string, number>> {
    await this.rehearsalOnly();
    return seedRehearsal(this.ctx.storage, rows, Date.now());
  }

  async recoveryRehearsalDrop(): Promise<void> {
    await this.rehearsalOnly();
    dropRehearsal(this.ctx.storage);
  }

  private async recoveryWriteRefused(): Promise<void> {
    await this.recoveryRefused();
    const held = this.heldRefusal();
    if (held !== null) throw held;
  }

  private async rehearsalOnly(): Promise<void> {
    await this.recoveryWriteRefused();
    if (!recoveryConfig(this.env.TUMPEL_RECOVERY).rehearsalTenants.includes(this.tenantName())) {
      throw new Error(`tenant ${this.tenantName()} is not a recovery rehearsal tenant`);
    }
  }

  private restartSoon(reason: string): void {
    void this.ctx.blockConcurrencyWhile(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      this.ctx.abort(reason);
    });
  }

  async handle(request: TenantRequest): Promise<TenantResponse> {
    await this.opened;
    const held = this.heldRefusal();
    if (held !== null) throw held;
    await this.settleLimits();
    return reportingRows(this.env, this.tenantName(), { operation: request.operation }, () =>
      this.runOperation(request),
    );
  }

  override async fetch(request: Request): Promise<Response> {
    const subscription = readEventSubscription(request);
    await this.opened;
    const held = this.heldRefusal();
    if (held !== null) {
      return problem(403, {
        code: "Forbidden",
        title: "Held at the recovery restore point",
        detail: held.message,
        fix: "Finish the recovery with the roll-forward operation, then retry",
      });
    }
    const accepted = readEventPages(acceptEventSocket(this.ctx, subscription), this.readEvents);
    if (accepted.kind === "CursorExpired") return eventCursorExpired(subscription.cursor, accepted.oldestEventId);
    if (!accepted.reset) {
      deliverEvents([accepted.server], this.readEvents);
      sendReady(accepted.server);
    }
    return new Response(null, { status: 101, webSocket: accepted.client });
  }

  override webSocketMessage(socket: WebSocket): void {
    socket.close(1003, "this connection sends events and takes no messages");
  }

  override webSocketClose(socket: WebSocket, code: number, reason: string): void {
    socket.close(code, reason);
  }

  handleForTenant(request: TenantRequest): Promise<TenantResponse> {
    return this.handle(request);
  }

  private resetOntoDeployedCode(): void {
    if (Date.now() - this.startedAt < RESET_INTERVAL_MS) return;
    this.ctx.abort("Tenant API reset onto the deployed code");
  }

  private async runOperation(request: TenantRequest): Promise<TenantResponse> {
    const admits = request.operation === "admit";
    if (!admits) this.expireSubscriptions(Date.now());
    const response = await serveTenantRequest(request, this.operations, () => this.resetOntoDeployedCode());
    await this.meterUsage(null);
    try {
      if (!admits || this.eventsAppended || this.clock.owesClock()) await this.finish();
    } catch (error: unknown) {
      if (!(error instanceof WorkUnsent)) throw error;
      if (this.sentByQueueHost(request)) return { result: { unprocessed: error.message } };
      console.error(`WorkUnsent: tenant ${this.tenantName()} sends it again at its next call: ${error.message}`);
      await armTenantAlarm(this.ctx.storage, [Date.now() + SEND_TIMEOUT_MS]);
    }
    if ("result" in response) await readPrompts(this.env.STORE, request.operation, response.result);
    return response;
  }

  private sentByQueueHost({ operation, input }: TenantRequest): boolean {
    return operation === "hostMessage" && this.work.takesFrom(FromHostSchema.parse(input).hostId);
  }

  async hostDoor(hostId: string, door?: HostDoor): Promise<void> {
    await this.serveWork("hostDoor", async () => {
      this.enterBy(hostId, door);
      await this.clock.tell(this.env.CLOCK, this.tenantName());
      await this.armAlarm();
    });
  }

  private enterBy(hostId: string, door?: HostDoor): void {
    const wasBehind = this.work.takesFrom(hostId);
    this.work.setDoor(hostId, door);
    if (door !== undefined && !wasBehind) this.handOverHost(hostId);
  }

  private handOverAll(): void {
    for (const hostId of this.work.movedHosts()) this.handOverHost(hostId);
    if (this.clock.keepsHostless()) this.handOverHostless(this.tenantName());
    this.judgeAllDue();
    this.startCopy();
    this.clock.handOverBy(this.env.CF_VERSION_METADATA.id);
  }

  private handOverHost(hostId: string): void {
    for (const session of this.records.openSessions(hostId)) this.sessionStored(null, session);
    this.noteDrain(hostId);
  }

  private handOverHostless(tenantId: string): void {
    this.noteSchedules(tenantId);
    this.noteKeyReads();
  }

  async due(work: DueWork, dueAt: string, lastTry: boolean): Promise<void> {
    await this.serveWork("due", async () => {
      await this.takeDue(this.tenantName(), work, dueAt, lastTry);
      await this.finish();
    });
  }

  private async takeDue(tenantId: string, work: DueWork, dueAt: string, lastTry: boolean): Promise<void> {
    const now = Math.max(Date.now(), Date.parse(dueAt));
    if ((work.type === "TriggerDue" || work.type === "KeyReadDue") && !this.clock.keepsHostless())
      return this.clock.cancel(work);
    switch (work.type) {
      case "TriggerDue":
        if (!this.scheduleArmed(work.triggerId)) return this.clock.cancel(work);
        return this.fireDueSchedules(tenantId, now, (trigger) => this.checkTriggerStart(tenantId, trigger, now), {
          only: work.triggerId,
          dueAt,
          lastTry,
        });
      case "SessionStepDue":
        return this.takeDueSteps(tenantId, now, work.sessionId);
      case "ResendDue":
        return this.resendDue(tenantId, now, { only: work.sessionId, dueAt, lastTry });
      case "LimitWakeDue":
        return this.wakeDue(tenantId, now, { only: work.sessionId, dueAt, lastTry });
      case "SubscriptionDue":
        return this.expireSubscriptions(now, work.subscriptionId);
      case "HostDrainDue":
        return this.revokeDue(tenantId, now, work.hostId);
      case "KeyReadDue":
        return this.takeDueKeyReads(tenantId, now, work.prebuildConfigurationId);
    }
  }

  async turnReady(hostId: string, ready: TurnReady | Question): Promise<void> {
    await this.serveWork("turnReady", async () => {
      await this.turnReadyOn(this.tenantName(), hostId, ready);
      await this.finish();
    });
  }

  async hostFinishes(hostId: string): Promise<boolean> {
    await this.opened;
    await this.revoking.get(hostId);
    return this.finishesUntil(hostId) > Date.now();
  }

  async hostListens(hostId: string): Promise<void> {
    await this.opened;
    await this.pushSteersOn(hostId);
    for (const question of this.questionsOn(hostId)) await this.turnReady(hostId, question);
  }

  async hostReported(hostId: string, sent: unknown): Promise<HostReportResult> {
    const read = HostReportSchema.safeParse(sent);
    if (!read.success) return { kind: "Refused", detail: z.prettifyError(read.error) };
    const report = read.data;
    const { boxCapacity, usage, heldTurnIds, heldSessionIds, heldClaudeSetupIds } = report;
    const tenantId = this.tenantName();
    const now = Date.now();
    const heard = {
      tenantId,
      hostId,
      boxCapacity,
      usage,
      heldTurnIds,
      now,
      diskFree: diskFreeOf(report),
      channelProtocol: SIGNED_CHANNEL_PROTOCOL,
    };
    await this.opened;
    const itself = tenantApi({ getByName: () => this }, tenantId);
    const { next } = await serveHost(hostId, report.sentAt, async () => {
      this.enterBy(hostId, "SupervisorApi");
      const { supervisorVersion, protocolVersion, channelProtocolOldest, guestProtocol } = report;
      const versions = { supervisorVersion, protocolVersion, channelProtocolOldest, guestProtocol };
      const greeting = JSON.stringify([boxCapacity, versions]);
      const greeted = this.signsRequests(hostId) && this.hostPresent(hostId);
      if (!greeted || this.greetings.get(hostId) !== greeting) {
        await storeHostVersions(this.env.DB, hostId, versions, now);
        await itself.call("hostHello", heard);
        this.greetings.set(hostId, greeting);
      }
      await itself.call("hostHeartbeat", {
        ...heard,
        heldSessionIds,
        heldClaudeSetupIds,
        reportedHealth: report.health ?? "Healthy",
        reportedHealthDetail: report.healthDetail,
      });
    });
    const { stored, memory } = splitTurnMemory(report.telemetry);
    if (memory.length > 0) recordTurnMemory(this.tenantDb, hostId, memory);
    await this.telemetry.keep(this.env.WORK, tenantId, hostId, report.sentAt, stored);
    const { holds, orders } = await this.standingOf(hostId);
    const { memoryOversubscriptionPercent } = await this.hostEntry(tenantId, hostId);
    const openOrders = openOrdersOf([...next, ...orders, ...(await this.openSetupOrders(tenantId, hostId, now))]);
    return { kind: "Taken", standing: { holds, openOrders, memoryOversubscriptionPercent } };
  }

  async hostSent(hostId: string, signedAt: string, sent: unknown): Promise<HostMessageResult> {
    const read = HostMessageSchema.safeParse(sent);
    if (!read.success) return { kind: "Refused", detail: z.prettifyError(read.error) };
    const message = read.data;
    await this.opened;
    if (message.type === "TurnReady") {
      const { ofOthers, elsewhere } = await this.misaskedTurns(hostId, message);
      if (ofOthers.length > 0)
        return { kind: "Refused", detail: `turns ${ofOthers} are not of session ${message.sessionId}` };
      if (elsewhere.length > 0) return { kind: "TakenWithReply", reply: { type: "TurnNotWanted", turnIds: elsewhere } };
    }
    const { answer, next } = await serveHost(hostId, signedAt, async () => {
      const stored = await storeHostMessage({ getByName: () => this }, this.tenantName(), hostId, message).catch(
        (failure: unknown) => {
          throw causeOf(failure);
        },
      );
      const answered = message.type === "TurnReady" ? message.sessionId : undefined;
      const question = this.questionsOn(hostId).find(
        ({ sessionId }) => sessionId !== answered && !this.answering.has(sessionId),
      );
      if (question !== undefined) await this.turnReady(hostId, question);
      return stored;
    });
    if ("unprocessed" in answer) throw new Error(answer.unprocessed);
    const { reply } = answer;
    if (reply?.type === "Refused") {
      console.error(`MessageRefused: host ${hostId} (${message.type}): ${reply.reason}`);
      return { kind: "Refused", detail: reply.reason };
    }
    const go = next.findIndex(({ type }) => type === "TurnGo" || type === "TurnNotWanted");
    const at = go === -1 && message.type !== "TurnReady" ? 0 : go;
    const [follows] = at === -1 ? [] : next.splice(at, 1);
    for (const order of openOrdersOf(next)) this.ctx.waitUntil(this.line.order(hostId, order, Date.now()));
    const ends = message.type === "TurnComplete" || message.type === "TurnFailed";
    const does = reply ?? follows ?? (ends ? await this.snapshotAskedOf(message.turnId) : undefined);
    return does === undefined ? { kind: "Taken" } : { kind: "TakenWithReply", reply: does };
  }

  async wakeSubscription({ subscriptionId }: WakeSubscription): Promise<void> {
    await this.serveWork("wakeSubscription", async () => {
      await this.wakeQueued(this.tenantName(), subscriptionId, Date.now());
      await this.finish();
    });
  }

  outsideCall(work: OutsideWork): Promise<OutsideCall | NothingToDo> {
    const tenantId = this.tenantName();
    return this.serveWork("outsideCall", () =>
      work.type === "CallWebhook" ? this.webhookCall(tenantId, work) : this.pushCall(tenantId, work),
    );
  }

  async outsideCallEnded({ work, end, lastTry }: OutsideCallEnd): Promise<void> {
    await this.serveWork("outsideCallEnded", async () => {
      if (work.type === "CallWebhook") this.webhookCallEnded(this.tenantName(), work, end);
      else this.pushCallEnded(work, end, lastTry);
    });
  }

  async recordMetrics({ hostId, metrics }: RecordMetrics): Promise<void> {
    await this.serveWork("recordMetrics", () =>
      this.telemetry.record(this.tenantName(), hostId, MetricBatchSchema.parse(metrics)),
    );
  }

  judgement({ turnId }: JudgeTurn): Promise<Judgement | NothingToDo> {
    return this.serveWork("judgement", () => this.judgementOf(turnId));
  }

  async judged(judged: Verdicts): Promise<void> {
    await this.serveWork("judged", async () => {
      this.storeVerdicts(judged);
      await this.finish();
    });
  }

  async judgingFailed(failed: JudgingFailed): Promise<void> {
    await this.serveWork("judgingFailed", async () => {
      this.endJudging(failed);
      await this.finish();
    });
  }

  private copying(turn: Pick<OldTurn, "turnId"> | null): CopyTurn | undefined {
    return this.ctx.storage.kv.get<CopyTurn>(copyingKey(turn));
  }

  private copyingRanges(): CopyTurn[] {
    return [...this.ctx.storage.kv.list<CopyTurn>({ prefix: `${COPYING_KEY}/` })].map(([, copy]) => copy);
  }

  private startCopy(): void {
    const single = this.copying(null);
    for (const { turn } of this.copyingRanges()) this.queueCopy(turn);
    if (single?.turn) this.queueCopy(single.turn);
    if (single || RANGES.some((range) => endedAfter(this.ctx.storage, range, 1).length > 0)) this.queueCopy(null);
  }

  private queueCopy(turn: OldTurn | null): void {
    const copy: CopyTurn = { type: "CopyTurn", run: this.env.CF_VERSION_METADATA.id, turn };
    this.ctx.storage.kv.put<CopyTurn>(copyingKey(turn), copy);
    this.work.addCopy(`${copy.run}/${turn?.turnId ?? ""}`, copy);
  }

  async oldTurnCopied(copy: CopyTurn, givesUp: boolean): Promise<void> {
    await this.serveWork("oldTurnCopied", async () => {
      const tenantId = this.tenantName();
      const { turn } = copy;
      if (turn !== null) await this.settleCopy(turn, givesUp);
      if (this.isNewest(copy)) {
        const after = (turnId: string): Promise<OldTurn | null> =>
          oldTurnAfter(this.ctx.storage, this.records, givesUp ? null : this.env.DB, tenantId, turnId);
        if (turn === null) await this.startRanges(tenantId, after);
        else {
          const next = await after(turn.turnId);
          const left = next ?? (await after(rangeOf(turn.turnId)));
          if (this.isNewest(copy)) this.goOnCopying(tenantId, turn, next, left);
        }
      }
      await this.work.sendCopy(this.env, tenantId);
    });
  }

  private isNewest({ run, turn }: CopyTurn): boolean {
    const copy = this.copying(turn);
    return copy?.run === run && copy.turn?.turnId === turn?.turnId;
  }

  private async settleCopy(turn: OldTurn, givesUp: boolean): Promise<void> {
    const { sessionId, turnId } = turn;
    await this.deleting.get(sessionId)?.catch(() => undefined);
    if (this.records.session(sessionId) === null) this.queueDiscard(turn);
    else if (givesUp) this.ctx.storage.kv.put<OldTurn>(`${GIVEN_UP}${sessionId}/${turnId}`, turn);
  }

  private queueDiscard(turn: OldTurn): void {
    this.work.addCopy(`discard/${turn.turnId}`, { type: "DiscardCopy", turn });
  }

  protected override async deleteSession(tenantId: string, sessionId: string, now: number): Promise<SessionDeleted> {
    const deleted = await super.deleteSession(tenantId, sessionId, now);
    if (deleted.kind !== "Deleted") return deleted;
    const { kv } = this.ctx.storage;
    for (const [key, turn] of [...kv.list<OldTurn>({ prefix: `${GIVEN_UP}${sessionId}/` })]) {
      this.queueDiscard(turn);
      kv.delete(key);
    }
    return deleted;
  }

  private async startRanges(tenantId: string, after: (turnId: string) => Promise<OldTurn | null>): Promise<void> {
    let isCopied = true;
    for (const range of RANGES) {
      const goesOn = this.copying({ turnId: range }) !== undefined;
      const first = goesOn ? null : await after(range);
      if (first !== null) this.queueCopy(first);
      isCopied &&= !goesOn && first === null;
    }
    this.ctx.storage.kv.delete(COPYING_KEY);
    if (isCopied) this.rangeEnded(tenantId, null);
  }

  private goOnCopying(tenantId: string, turn: OldTurn, next: OldTurn | null, left: OldTurn | null): void {
    if (next !== null) {
      this.queueCopy(next);
      return;
    }
    this.ctx.storage.kv.delete(copyingKey(turn));
    this.rangeEnded(tenantId, left);
  }

  private rangeEnded(tenantId: string, left: OldTurn | null): void {
    const open = `${this.copyingRanges().length} of ${RANGES.length} ranges go on`;
    console.log(
      left === null
        ? `TranscriptsCopied: every turn that ended has its row in a range of tenant ${tenantId}, and ${open}`
        : `TranscriptsLeft: tenant ${tenantId} may have turns without a row in a range, from turn ${left.turnId} on, the next release tries again, and ${open}`,
    );
  }

  private async serveWork<Answer>(operation: string, serve: () => Promise<Answer>): Promise<Answer> {
    await this.opened;
    const held = this.heldRefusal();
    if (held !== null) throw held;
    return reportingRows(this.env, this.tenantName(), { operation }, serve);
  }

  async deleteSnapshot({ storageKey }: SnapshotDeletionMessage): Promise<void> {
    await this.opened;
    const held = this.heldRefusal();
    if (held !== null) throw held;
    await this.deleteSnapshotObjects(storageKey);
  }

  private async finish(): Promise<void> {
    const tenantId = this.tenantName();
    await this.tellHosts();
    await this.answerFreed(tenantId);
    await this.advanceDrains(tenantId, Date.now());
    await this.offerDue(tenantId);
    const subscriptionDirty = this.takeSubscriptionAlarmDirty();
    const pushDirty = this.takePushDirty();
    const lifecycleDirty = this.takeLifecycleAlarmDirty();
    if (subscriptionDirty || pushDirty || lifecycleDirty) await this.armAlarm();
    this.wakeEvents();
    this.wakeWebhooks();
    if (pushDirty) this.ctx.waitUntil(this.deliverPushes(tenantId));
    this.ctx.waitUntil(
      this.work.sendCopy(this.env, tenantId).catch((error: unknown) => {
        console.error(`CopyUnsent: tenant ${tenantId} sends it again at its next call: ${errorOf(error).message}`);
      }),
    );
    await Promise.all([
      this.clock.tell(this.env.CLOCK, tenantId).finally(() => this.work.send(this.env, tenantId)),
      this.clock.keepsHostless() ? this.sendDeletions(tenantId) : undefined,
    ]);
  }

  private async settleHostless(tenantId: string): Promise<void> {
    const moved = this.work.tenantMoved();
    if (moved === this.clock.keepsHostless()) return;
    this.clock.keepHostless(moved);
    if (!moved) return this.armAlarm();
    this.handOverHostless(tenantId);
  }

  private sendDeletions(tenantId: string): Promise<void> {
    const queued = queueSnapshotDeletions(
      this.ctx.storage,
      this.env.SESSION_ARCHIVE,
      tenantId,
      Date.now(),
      Number.MAX_SAFE_INTEGER,
    );
    return within(SEND_TIMEOUT_MS, "the deletion queue", queued).catch(
      workUnsent("the queue did not take the snapshot deletions of this change"),
    );
  }

  private wakeEvents(): void {
    if (!this.eventsAppended) return;
    this.eventsAppended = false;
    deliverEvents(this.ctx.getWebSockets(), this.readEvents);
    this.ctx.waitUntil(this.env.EVENTS.getByName(this.tenantName()).wake());
  }

  private readonly readEvents = (input: ListEventsInput): Listed => listEvents(this.records, input);

  private wakeWebhooks(): void {
    const tenantId = this.tenantName();
    for (const wake of this.takeWebhookWakes()) {
      this.ctx.waitUntil(
        this.env.WEBHOOKS.getByName(webhookSenderName(tenantId, wake.webhookEndpointId)).wake({ tenantId, ...wake }),
      );
    }
  }

  private readonly operations: TenantHandlers = {
    listArbiters: (input) => this.listArbiters(input),
    getArbiter: ({ tenantId, arbiterId }) => ({ arbiter: this.getArbiter(tenantId, arbiterId) }),
    createArbiter: ({ tenantId, caller, arbiter, now }) => ({
      written: this.createArbiter(tenantId, caller, arbiter, now),
    }),
    updateArbiter: ({ tenantId, arbiterId, caller, arbiter, now }) => ({
      written: this.updateArbiter(tenantId, arbiterId, caller, arbiter, now),
    }),
    deleteArbiter: ({ tenantId, arbiterId }) => ({ deleted: this.deleteArbiter(tenantId, arbiterId) }),
    arbiterKey: async ({ tenantId, arbiterId }) => ({ found: await this.arbiterKey(tenantId, arbiterId) }),
    recordRuling: ({ tenantId, ruling }) => ({ recorded: this.recordRuling(tenantId, ruling) }),
    listRulings: ({ tenantId, filter }) => this.listRulings(tenantId, filter),
    getRuling: ({ tenantId, rulingId }) => ({ found: this.getRuling(tenantId, rulingId) }),
    recordRulingOutcome: (input) => ({ recorded: this.recordRulingOutcome(input) }),
    listPersonas: (input) => this.pagePersonas(input),
    listConfigResources: ({ tenantId }) => ({
      personas: this.listPersonas(tenantId),
      arbiters: this.allArbiters(tenantId),
      crews: this.allCrews(tenantId),
      triggers: this.allTriggers(tenantId),
      sessionLifecycle: tenantTimeouts(this.tenantDb),
      onboardedSecretSetIds: this.onboardedSecretSetIds(),
      openSessions: this.openSessions(),
    }),
    readSessionLifecycle: () => ({ lifecycle: this.sessionLifecycleRead() }),
    setSessionLifecycle: ({ timeouts }) => ({ lifecycle: this.setSessionLifecycle(timeouts) }),
    getPersona: ({ tenantId, personaId }) => ({ persona: this.getPersona(tenantId, personaId) }),
    readPersonaSecretKeys: (input) => ({ read: this.#readPersonaSecretKeys(input) }),
    readSecretSetKeys: ({ secretSetIds }) => ({ read: this.#readSecretSetKeys(secretSetIds) }),
    createPersona: ({ tenantId, caller, persona, now }) => ({
      written: this.createPersona(tenantId, caller, persona, now),
    }),
    updatePersona: ({ tenantId, caller, personaId, persona, role, now }) => ({
      written: this.patchPersona(tenantId, caller, personaId, persona, role, now),
    }),
    patchPersona: ({ tenantId, caller, personaId, patch, role, now }) => ({
      written: this.patchPersona(tenantId, caller, personaId, patch, role, now),
    }),
    patchPersonaFiles: ({ tenantId, personaId, expectedFiles, files, now }) => ({
      written: this.patchPersonaFiles(tenantId, personaId, expectedFiles, files, now),
    }),
    deletePersona: async ({ tenantId, personaId }) => ({ deleted: await this.deletePersona(tenantId, personaId) }),
    listCrews: (input) => this.listCrews(input),
    getCrew: ({ tenantId, crewId }) => ({ crew: this.getCrew(tenantId, crewId) }),
    createCrew: ({ tenantId, crew, now }) => ({ written: this.writeCrew(tenantId, null, crew, now) }),
    updateCrew: ({ tenantId, crewId, crew, now }) => ({ written: this.writeCrew(tenantId, crewId, crew, now) }),
    deleteCrew: ({ tenantId, crewId }) => ({ deleted: this.deleteCrew(tenantId, crewId) }),
    open: ({ tenantId, now }) => {
      this.open(tenantId, now);
      return {};
    },
    supervisorUpdate: ({ hostId, message }) => {
      this.supervisorUpdate(hostId, message);
      return {};
    },
    supervisorUpdates: ({ hostIds }) => ({ byHost: this.supervisorUpdates(hostIds) }),
    listSecretSets: (input) => ({ read: this.listSecretSets(input) }),
    getSecretSet: ({ tenantId, secretSetId }) => ({ read: this.getSecretSet(tenantId, secretSetId) }),
    createSecretSet: async ({ tenantId, caller, secretSet, githubUser, now }) => ({
      written: await this.createSecretSet(tenantId, caller, secretSet, githubUser, now),
    }),
    updateSecretSet: async ({ tenantId, secretSetId, change, githubUser, now }) => ({
      updated: await this.updateSecretSet(tenantId, secretSetId, change, githubUser, now),
    }),
    patchSecretSet: async ({ tenantId, secretSetId, patch, githubUser, now }) => ({
      patched: await this.patchSecretSet(tenantId, secretSetId, patch, githubUser, now),
    }),
    setSecretMember: async ({ tenantId, caller, secretSetId, member, githubUser, now }) => ({
      set: await this.setSecretMember(tenantId, caller, secretSetId, member, githubUser, now),
    }),
    removeSecretMember: ({ tenantId, caller, secretSetId, name, now }) => ({
      removed: this.removeSecretMember(tenantId, caller, secretSetId, name, now),
    }),
    deleteSecretSet: ({ secretSetId }) => ({ deleted: this.deleteSecretSet(secretSetId) }),
    applyConfig: async ({ tenantId, writes, now }) => ({ applied: await this.applyConfig(tenantId, writes, now) }),
    listConnectors: (input) => this.pageConnectors(input),
    getConnector: ({ tenantId, connectorId, now }) => ({ connector: this.getConnector(tenantId, connectorId, now) }),
    createConnector: ({ tenantId, auth, name, url, now }) => ({
      written: this.createConnector(tenantId, auth, name, url, now),
    }),
    renameConnector: ({ tenantId, connectorId, updatedAt, name, now }) => ({
      written: this.renameConnector(tenantId, connectorId, updatedAt, name, now),
    }),
    deleteConnector: ({ connectorId, updatedAt }) => ({ deleted: this.deleteConnector(connectorId, updatedAt) }),
    setStaticToken: async ({ tenantId, connectorId, updatedAt, value, now }) => ({
      written: await this.setStaticToken(tenantId, connectorId, updatedAt, value, now),
    }),
    clearConnectorCredential: async ({ tenantId, connectorId, updatedAt, now }) => ({
      written: await this.clearConnectorCredential(tenantId, connectorId, updatedAt, now),
    }),
    startConnectorAuthorization: async ({
      tenantId,
      principalId,
      connectorId,
      updatedAt,
      controlPlaneOrigin,
      now,
    }) => ({
      started: await this.startConnectorAuthorization(
        tenantId,
        principalId,
        connectorId,
        updatedAt,
        controlPlaneOrigin,
        now,
      ),
    }),
    connectorCallback: async ({ claims, stateHash, callback, initiatorIsOwner, now }) => ({
      settled: await this.connectorCallback(claims, stateHash, callback, initiatorIsOwner, now),
    }),
    serveConnectorToken: async ({ turnId, connectorId, now }) => ({
      served: await this.serveConnectorToken(turnId, connectorId, now),
    }),
    turnInBox: ({ turnId, boxId }) => ({ admission: this.turnInBox(turnId, boxId) }),
    unknownConnectors: ({ connectorIds }) => ({ unknownConnectorIds: this.unknownConnectors(connectorIds) }),
    startOpenRouterAuthorization: async ({ tenantId, principalId, input, now }) => ({
      started: await this.startOpenRouterAuthorization(tenantId, principalId, input, now),
    }),
    getOpenRouterAuthorization: ({ tenantId, principalId, openRouterAuthorizationId }) => ({
      read: this.getOpenRouterAuthorization(tenantId, principalId, openRouterAuthorizationId),
    }),
    openRouterCallback: async ({ openRouterAuthorizationId, callback, now }) => ({
      settled: await this.openRouterCallback(openRouterAuthorizationId, callback, now),
    }),
    openRouterSecretSets: () => ({ names: this.openRouterSecretSets() }),
    startMistralSignIn: async ({ tenantId, principalId, input, now }) => ({
      started: await this.startMistralSignIn(tenantId, principalId, input, now),
    }),
    getMistralSignIn: async ({ tenantId, principalId, mistralSignInId, now }) => ({
      read: await this.getMistralSignIn(tenantId, principalId, mistralSignInId, now),
    }),
    startClaudeSetup: async ({ tenantId, input, now }) => ({
      started: await this.startClaudeSetup(tenantId, input, now),
    }),
    getClaudeSetup: async ({ tenantId, claudeSetupId, now }) => ({
      setup: await this.getClaudeSetup(tenantId, claudeSetupId, now),
    }),
    listClaudeSetups: (input) => this.listClaudeSetups(input),
    submitClaudeSetupCode: async ({ tenantId, claudeSetupId, code, now }) => ({
      coded: await this.submitClaudeSetupCode(tenantId, claudeSetupId, code, now),
    }),
    writeClaudeSetupToken: async ({ tenantId, claudeSetupId, credential, token, tokenExpiresAt, now }) => ({
      stored: await this.writeClaudeSetupToken(tenantId, claudeSetupId, credential, token, tokenExpiresAt, now),
    }),
    prepareClaudeSetup: async ({ tenantId, stored, hostId, now }) => ({
      prepared: await this.prepareClaudeSetup(tenantId, stored, hostId, now),
    }),
    listPrebuilds: (input) => this.listPrebuilds(input),
    getPrebuild: ({ tenantId, prebuildId }) => ({ prebuild: this.getPrebuild(tenantId, prebuildId) }),
    getPrebuildFailure: ({ tenantId, prebuildId }) => ({ failure: this.getPrebuildFailure(tenantId, prebuildId) }),
    createPrebuildConfiguration: async (input) => ({ created: await this.createPrebuildConfiguration(input) }),
    listPrebuildConfigurations: (input) => this.listPrebuildConfigurations(input),
    getPrebuildConfiguration: ({ prebuildConfigurationId }) => ({
      prebuildConfiguration: this.getPrebuildConfiguration(prebuildConfigurationId),
    }),
    updatePrebuildConfiguration: (input) => ({ updated: this.updatePrebuildConfiguration(input) }),
    attachPrebuildConfigurationSecretSet: (input) => ({ attached: this.attachPrebuildConfigurationSecretSet(input) }),
    detachPrebuildConfigurationSecretSet: (input) => ({ detached: this.detachPrebuildConfigurationSecretSet(input) }),
    setPrebuildConfigurationStatus: async (input) => ({ updated: await this.setPrebuildConfigurationStatus(input) }),
    deletePrebuildConfiguration: async (input) => ({ deleted: await this.deletePrebuildConfiguration(input) }),
    getPrebuildSettings: () => ({ settings: this.prebuildSettingsOf() }),
    updatePrebuildSettings: (input) => ({ settings: this.updatePrebuildSettings(input) }),
    prebuildPushed: async (input) => ({ queued: await this.prebuildPushed(input) }),
    baseImageReleased: async (input) => ({ keyReadsWritten: await this.baseImageReleased(input) }),
    repositoryReadToken: async ({ tenantId, personaId, repository, now, permissions }) => ({
      read: await this.repositoryReadToken(tenantId, personaId, repository, now, permissions),
    }),
    startSession: async ({ tenantId, input: { hosts: _hosts, ...input }, now }) => ({
      started: await this.startSession(tenantId, input, now),
    }),
    startSessionFromIssue: async ({ tenantId, input: { hosts: _hosts, ...input }, issue, now }) => ({
      started: await this.startSessionFromIssue(tenantId, input, issue, now),
    }),
    sendTurn: async ({ tenantId, sessionId, send, caller, hosts, now }) => ({
      sent: await this.sendTurn(
        tenantId,
        sessionId,
        send,
        caller,
        hosts,
        now,
        null,
        this.sendRefused(caller, hosts, now),
      ),
    }),
    stopSession: async ({ tenantId, sessionId, cancelledBy, now }) => ({
      stopped: await this.stopSession(tenantId, sessionId, cancelledBy, now),
    }),
    steerTurn: async ({ tenantId, turnId, steer, now }) => ({
      sent: await this.steerTurn(tenantId, turnId, steer.prompt, now),
    }),
    listSteers: (input) => this.listSteers(input),
    cancelTurn: async ({ tenantId, turnId, cancelledBy, now }) => ({
      cancelled: await this.cancelTurn(tenantId, turnId, cancelledBy, now),
    }),
    archiveSession: async ({ tenantId, sessionId, now }) => ({
      archived: await this.archiveSession(tenantId, sessionId, now),
    }),
    archiveBulkSessions: async ({ tenantId, sessionIds, now }) => {
      const results: TenantResult<"archiveBulkSessions">["results"] = [];
      for (const sessionId of new Set(sessionIds)) {
        results.push({ sessionId, archived: await this.archiveSession(tenantId, sessionId, now) });
      }
      return { results };
    },
    createSubscription: ({ tenantId, subscription, now }) => ({
      created: this.createSubscription(tenantId, subscription, now),
    }),
    listSubscriptions: (input) => this.listSubscriptions(input),
    getSubscription: ({ tenantId, subscriptionId }) => ({
      subscription: this.getSubscription(tenantId, subscriptionId),
    }),
    pauseSubscription: (input) => ({ paused: this.pauseSubscription(input) }),
    resumeSubscription: ({ tenantId, subscriptionId, now }) => ({
      resumed: this.resumeSubscription(tenantId, subscriptionId, now),
    }),
    deleteSubscription: ({ subscriptionId, now }) => ({ deleted: this.deleteSubscription(subscriptionId, now) }),
    setSmartSubscription: (input) => ({ set: this.setSmartSubscription(input) }),
    createTrigger: async ({ tenantId, trigger, principalId, now, caller }) => {
      const created = this.createTrigger(tenantId, trigger, principalId, now, caller);
      if (created.kind === "Created") await this.armAlarm();
      if (created.kind === "LimitReached") this.countWakeRefused(created, caller, now);
      return { created };
    },
    setWakeTriggers: async (input) => {
      const set = await this.setWakeTriggers(input);
      if (set.kind === "LimitReached") this.countWakeRefused(set, input.caller, input.now);
      return { set };
    },
    listTriggers: (input) => this.listTriggers(input),
    getTrigger: ({ tenantId, triggerId }) => ({ trigger: this.getTrigger(tenantId, triggerId) }),
    pauseTrigger: async ({ tenantId, triggerId, now }) => {
      const trigger = this.pauseTrigger(tenantId, triggerId, now);
      if (trigger?.source.kind === "Schedule") await this.armAlarm();
      return { trigger };
    },
    resumeTrigger: async ({ tenantId, triggerId, now }) => {
      const trigger = this.resumeTrigger(tenantId, triggerId, now);
      if (trigger?.source.kind === "Schedule") await this.armAlarm();
      return { trigger };
    },
    updateTrigger: async ({ tenantId, triggerId, patch, principalId, now }) => {
      const updated = this.updateTrigger(tenantId, triggerId, patch, principalId, now);
      if (updated.kind === "Updated") await this.armAlarm();
      return { updated };
    },
    deleteTrigger: async ({ triggerId }) => {
      const deleted = this.deleteTrigger(triggerId);
      if (deleted) await this.armAlarm();
      return { deleted };
    },
    triggerFired: async (input) => ({
      fired: await this.triggerFired(input, (trigger) => this.checkTriggerStart(input.tenantId, trigger, input.now)),
    }),
    connectorDelivered: (input, tenantApiVersion) => this.connectorDelivered(input, tenantApiVersion),
    changeMerged: (input) => ({ merged: this.changeMerged(input) }),
    completeSubscription: ({ tenantId, subscriptionId, now }) => ({
      completed: this.completeSubscription(tenantId, subscriptionId, now),
    }),
    readSubscriptionSettings: () => ({ settings: subscriptionSettingsOf(this.tenantDb) }),
    setSubscriptionSettings: ({ settings }) => {
      writeSubscriptionSettings(this.tenantDb, settings);
      return { settings: subscriptionSettingsOf(this.tenantDb) };
    },
    setBulkSessionTags: (input) => this.setBulkSessionTags(input),
    patchSession: async (input) => ({ patched: await this.patchSession(input) }),
    patchSessionTags: ({ tenantId, sessionId, patch, now }) => ({
      tagged: this.patchSessionTags(tenantId, sessionId, patch, now),
    }),
    deleteSession: async ({ tenantId, sessionId }) => ({
      deleted: await this.deleteSession(tenantId, sessionId, Date.now()),
    }),
    getSession: async ({ tenantId, sessionId }) => ({ session: await this.readSession(tenantId, sessionId) }),
    getBulkSessions: ({ tenantId, sessionIds }) => ({ sessions: this.readBulkSessions(tenantId, sessionIds) }),
    readSessionView: async (input) => ({ view: await this.readSessionView(input) }),
    listSessions: ({ tenantId, filter }) => this.listSessions(tenantId, filter),
    listSessionStatuses: (input) => this.listSessionStatuses(input),
    listTurns: (input) => this.listTurns(input),
    getTurn: async ({ tenantId, turnId }) => ({ turn: await this.readTurn(tenantId, turnId) }),
    listEvents: (input) => ({ listed: this.readEvents(input) }),
    followEvents: ({ afterEventId }) => {
      const cursor = eventCursor(this.records, afterEventId);
      if (cursor.kind === "CursorExpired") return cursor;
      return { kind: "Followed", lastEventId: afterEventId ?? cursor.lastEventId };
    },
    recordStartRefusal: (input) => this.recordStartRefusal(input),
    recordSendRefusal: (input) => this.recordSendRefusal(input),
    listPushSubscriptions: (input) => this.listPushSubscriptions(input),
    createPushSubscription: async ({ tenantId, principalId, subscription, now }) => ({
      subscription: await this.createPushSubscription(tenantId, principalId, subscription, now),
    }),
    deletePushSubscription: ({ principalId, pushSubscriptionId }) => ({
      deleted: this.deletePushSubscription(principalId, pushSubscriptionId),
    }),
    listWebhookEndpoints: (input) => this.listWebhookEndpoints(input),
    createWebhookEndpoint: ({ tenantId, endpoint, now }) => ({
      endpoint: this.createWebhookEndpoint(tenantId, endpoint, now),
    }),
    getWebhookEndpoint: ({ tenantId, webhookEndpointId }) => ({
      endpoint: this.getWebhookEndpoint(tenantId, webhookEndpointId),
    }),
    deleteWebhookEndpoint: ({ webhookEndpointId }) => ({
      deleted: this.deleteWebhookEndpoint(webhookEndpointId),
    }),
    setWebhookEndpointStatus: ({ webhookEndpointId, status }) => {
      this.setWebhookEndpointStatus(webhookEndpointId, status);
      return {};
    },
    getTurnFailure: async ({ tenantId, turnId }) => ({ failure: await this.getTurnFailure(tenantId, turnId) }),
    listStopFailures: (input) => this.listStopFailures(input),
    listSnapshots: (input) => this.listSnapshots(input),
    listCredentialHandovers: (input) => this.listCredentialHandovers(input),
    listHandedVariables: ({ hostId, turnIds }) => ({ handed: this.records.handedVariables(hostId, turnIds) }),
    recordTurnMemory: ({ hostId, turns }) => {
      recordTurnMemory(this.tenantDb, hostId, turns);
      return {};
    },
    groupTurnMemory: (input) => ({ grouped: groupTurnMemory(this.tenantDb, input) }),
    listTurnMemory: (input) => ({ turns: listTurnMemory(this.tenantDb, input) }),
    getSnapshot: ({ tenantId, snapshotId }) => ({ snapshot: this.getSnapshot(tenantId, snapshotId) }),
    transcriptCursor: async ({ tenantId, sessionId, after, turnId }) => ({
      cursor: await this.transcriptCursor(tenantId, sessionId, after, turnId),
    }),
    hostHello: async ({ tenantId, hostId, boxCapacity, usage, diskFree, now, channelProtocol, heldTurnIds }) => {
      await this.hostHello(tenantId, hostId, { boxCapacity, channelProtocol, usage, diskFree, now }, heldTurnIds);
      this.work.storeDoor(hostId);
      await this.settleHostless(tenantId);
      await this.failUncarriedSetups(hostId, channelProtocol, now);
      return { wakeDiskAvailableMib: this.wakeDisk(tenantId, hostId) };
    },
    hostHeartbeat: async (input) => {
      const { tenantId, hostId, boxCapacity, usage, diskFree, reportedHealth, now, channelProtocol } = input;
      const report = { boxCapacity, channelProtocol, usage, diskFree, now };
      await this.hostHeartbeat(tenantId, hostId, report, reportedHealth, input);
      await this.failUnheldClaudeSetups(hostId, input.heldClaudeSetupIds, now);
      return { wakeDiskAvailableMib: this.wakeDisk(tenantId, hostId) };
    },
    hostGone: async ({ tenantId, hostId, heardAt }) => {
      await this.hostGone(tenantId, hostId, Date.parse(heardAt));
      await this.settleHostless(tenantId);
      return {};
    },
    hostAdmissionRaised: async ({ tenantId, hostId }) => {
      await this.hostAdmissionRaised(tenantId, hostId);
      return {};
    },
    revokeHost: async ({ tenantId, hostId, hostName, drainUntil, alreadyRevoked }) => {
      await this.revokeHost(tenantId, hostId, hostName, drainUntil, alreadyRevoked, Date.now());
      return {};
    },
    runningTurnsByHost: () => ({ running: this.runningTurnsByHost() }),
    listHostUsage: (input) => this.pageHostUsage(input),
    readHostUsage: ({ tenantId, hostIds }) => ({ usage: this.readHostUsage(tenantId, hostIds) }),
    readUsage: () => ({ usage: this.limitsNow().meter.usage(Date.now()) }),
    readLimits: () => ({ limits: this.limitsView() }),
    setLimits: async () => {
      await this.readLimits();
      return { limits: this.limitsView() };
    },
    admit: (input) => this.admit(input),
    recordSoftLimitPass: ({ pass, now }) => {
      this.recordSoftLimitPass(pass, now);
      return {};
    },
    prepareOffer: async ({ tenantId, turnId, hostId, boxId, now }) => ({
      prepared: await this.prepareOffer(tenantId, turnId, hostId, boxId, now),
    }),
    hostMessage: async ({ tenantId, hostId, message }) => {
      labelRows({ message: message.type });
      const answer = await this.hostMessage(tenantId, hostId, message);
      return answer !== null && "unprocessed" in answer ? answer : { reply: answer };
    },
  };

  protected supervisorUpdate(hostId: string, message: SupervisorUpdateMessage): void {
    recordSupervisorUpdate(this.ctx.storage, hostId, message);
  }

  protected supervisorUpdates(hostIds: string[]): Record<string, SupervisorUpdates> {
    return supervisorUpdatesByHost(this.ctx.storage, hostIds);
  }

  private async sealPlaintext(): Promise<void> {
    const { secretValuesPlaintext: plaintext, secretValues, secretCredentials } = tenantSchema;
    const table = this.tenantDb
      .select({ name: sqliteMaster.name })
      .from(sqliteMaster)
      .where(and(eq(sqliteMaster.type, "table"), eq(sqliteMaster.name, getTableName(plaintext))))
      .get();
    if (table === undefined) return;
    const rows = this.tenantDb.select().from(plaintext).orderBy(plaintext.secretSetId, plaintext.name).all();
    if (rows.length === 0) {
      this.tenantDb.run(dropTable(plaintext));
      return;
    }
    const legacy = rows.map(({ secretSetId, name, provider, value, updatedAt }): PlaintextRow => {
      if (secretSetId === null || name === null || provider === null || value === null || updatedAt === null) {
        throw new Error("a legacy secret row is missing required fields");
      }
      return { secret_set_id: secretSetId, name, provider, value, updated_at: updatedAt };
    });
    const dataKey = await this.dataKey();
    const sealed: { member: LegacyMember; sealed: string }[] = [];
    for (const member of legacyMembers(legacy)) {
      sealed.push({
        member,
        sealed: await seal(dataKey, member.row.value, sealContext(member.row.secret_set_id, member.name)),
      });
    }
    this.records.transaction(() => {
      for (const { member, sealed: value } of sealed) {
        const { secret_set_id: secretSetId, updated_at: updatedAt, provider } = member.row;
        const { name, kind } = member;
        this.tenantDb.insert(secretValues).values({ secretSetId, name, kind, sealed: value, updatedAt }).run();
        if (kind === "ApiKey") {
          this.tenantDb.insert(secretCredentials).values({ secretSetId, name, provider }).run();
        }
      }
      this.tenantDb.run(dropTable(plaintext));
    });
  }

  protected open(tenantId: string, now: number): void {
    const { personas } = tenantSchema;
    this.records.transaction(() => {
      const existing = this.tenantDb.select({ personaId: personas.personaId }).from(personas).limit(1).get();
      if (existing !== undefined) return;
      const secretSetId = newId();
      this.insertSecretSet(secretSetId, DEFAULT_SECRET_SET, now);
      this.insertPersona(
        tenantId,
        newId(),
        {
          ...DEFAULT_PERSONA,
          secretSetIds: [secretSetId],
          connectorIds: [],
          boxMemoryMib: BoxMemoryLimit.DefaultMib,
          boxDiskMib: BoxDiskLimit.DefaultMib,
          boxRetention: "Auto",
          tumpelMcp: false,
          files: [],
        },
        now,
      );
    });
  }

  private personaFileRows(personaId: string): StoredPersona["files"] {
    const { personaFiles } = tenantSchema;
    return this.tenantDb
      .select({
        path: personaFiles.path,
        mediaType: personaFiles.mediaType,
        digest: personaFiles.digest,
        sizeBytes: personaFiles.sizeBytes,
        createdAt: personaFiles.createdAt,
        updatedAt: personaFiles.updatedAt,
      })
      .from(personaFiles)
      .where(eq(personaFiles.personaId, personaId))
      .orderBy(personaFiles.path)
      .all();
  }

  private persona(row: PersonaRow): StoredPersona {
    const { personaConnectors, personaTools } = tenantSchema;
    const connectorIds = this.tenantDb
      .select({ connectorId: personaConnectors.connectorId })
      .from(personaConnectors)
      .where(eq(personaConnectors.personaId, row.personaId))
      .orderBy(rowId(personaConnectors))
      .all()
      .map(({ connectorId }) => connectorId);
    const secretSetIds = this.personaSecretSets(row.personaId).map(({ secretSetId }) => secretSetId);
    const toolIds = this.tenantDb
      .select({ toolId: personaTools.toolId })
      .from(personaTools)
      .where(eq(personaTools.personaId, row.personaId))
      .orderBy(personaTools.position)
      .all()
      .map(({ toolId }) => toolId);
    const sessionLifecycle = this.personaLifecycle(row.personaId);
    const resolvedSessionLifecycle = this.resolvedLifecycle(row.personaId);
    return toPersona(row, this.personaFileRows(row.personaId), connectorIds, secretSetIds, toolIds, {
      sessionLifecycle,
      resolvedSessionLifecycle,
    });
  }

  private personaRows(where: SQL | undefined): PersonaRow[] {
    const { personas, personaMaxIdle } = tenantSchema;
    return this.tenantDb
      .select({ ...getTableColumns(personas), maxIdleSeconds: personaMaxIdle.maxIdleSeconds })
      .from(personas)
      .leftJoin(personaMaxIdle, eq(personaMaxIdle.personaId, personas.personaId))
      .where(where)
      .orderBy(personas.createdAt, personas.personaId)
      .all();
  }

  protected listPersonas(tenantId: string): StoredPersona[] {
    return this.personaRows(eq(tenantSchema.personas.tenantId, tenantId)).map((row) => this.persona(row));
  }

  private pagePersonas({
    tenantId,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
    harness,
    secretSetId,
    withTotal,
  }: TenantInput<"listPersonas">): TenantResult<"listPersonas"> {
    const { personas, personaMaxIdle, personaSecretSets, sessionRecords } = tenantSchema;
    const opened = this.tenantDb
      .select({ personaId: sessionRecords.personaId, lastTurnAt: max(sessionRecords.lastTurnAt).as("opened_turn_at") })
      .from(sessionRecords)
      .where(sql`${sessionRecords.isOpen} = 1`)
      .groupBy(sessionRecords.personaId)
      .as("opened");
    const closed = sql`(SELECT max(${sessionRecords.lastTurnAt}) FROM ${sessionRecords}
      WHERE ${sessionRecords.isOpen} = 0 AND ${sessionRecords.personaId} = ${personas.personaId})`;
    const lastUsedAt = sql<number | null>`nullif(max(coalesce(${closed}, 0), coalesce(${opened.lastTurnAt}, 0)), 0)`;
    const field = orderedBy(order, PERSONA_ORDER);
    const byHarness = field === "harness";
    const key =
      field === "lastUsedAt"
        ? sql`coalesce(${lastUsedAt}, ${absentKey(order)})`
        : byHarness
          ? [personas.harness, personas.name]
          : personas[field];
    const page = keyset(order, key, personas.personaId, after);
    const inSet =
      secretSetId === undefined
        ? undefined
        : exists(
            this.tenantDb
              .select({ personaId: personaSecretSets.personaId })
              .from(personaSecretSets)
              .where(
                and(
                  eq(personaSecretSets.personaId, personas.personaId),
                  eq(personaSecretSets.secretSetId, secretSetId),
                ),
              ),
          );
    const matches = and(
      eq(personas.tenantId, tenantId),
      searched(search, personas.name, personas.harness),
      harness === undefined ? undefined : eq(personas.harness, harness),
      inSet,
    );
    const rows = this.tenantDb
      .select({ ...getTableColumns(personas), maxIdleSeconds: personaMaxIdle.maxIdleSeconds, lastUsedAt })
      .from(personas)
      .leftJoin(personaMaxIdle, eq(personaMaxIdle.personaId, personas.personaId))
      .leftJoin(opened, eq(opened.personaId, personas.personaId))
      .where(and(matches, page.where))
      .orderBy(...page.orderBy)
      .limit(limit + 1)
      .all();
    const { items, nextCursor } = pageOf(
      rows,
      limit,
      order,
      (row) => ({ id: row.personaId, key: byHarness ? [row.harness, row.name] : (row[field] ?? absentKey(order)) }),
      (row) => ({ ...this.persona(row), lastUsedAt: row.lastUsedAt ?? undefined }),
    );
    const total = withTotal
      ? this.tenantDb.select({ total: count() }).from(personas).where(matches).get()?.total
      : undefined;
    return { personas: items, nextCursor, total };
  }

  protected getPersona(tenantId: string, personaId: string): StoredPersona | null {
    const { personas } = tenantSchema;
    const [row] = this.personaRows(and(eq(personas.tenantId, tenantId), eq(personas.personaId, personaId)));
    return row === undefined ? null : this.persona(row);
  }

  private writeFiles(personaId: string, files: readonly StoredFile[], now: number): void {
    const { personaFiles } = tenantSchema;
    const kept = new Set(files.map((file) => file.path));
    for (const held of this.personaFileRows(personaId).filter((row) => !kept.has(row.path))) {
      this.tenantDb
        .delete(personaFiles)
        .where(and(eq(personaFiles.personaId, personaId), eq(personaFiles.path, held.path)))
        .run();
    }
    for (const { path, mediaType, digest, sizeBytes } of files) {
      this.tenantDb
        .insert(personaFiles)
        .values({ personaId, path, mediaType, digest, sizeBytes, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: [personaFiles.personaId, personaFiles.path],
          set: { mediaType, digest, sizeBytes, updatedAt: now },
          setWhere: or(ne(personaFiles.digest, digest), ne(personaFiles.mediaType, mediaType)),
        })
        .run();
    }
  }

  private writeConnectors(personaId: string, connectorIds: readonly string[]): void {
    const { personaConnectors } = tenantSchema;
    this.tenantDb.delete(personaConnectors).where(eq(personaConnectors.personaId, personaId)).run();
    for (const connectorId of connectorIds) {
      this.tenantDb.insert(personaConnectors).values({ personaId, connectorId }).run();
    }
  }

  private writeTools(personaId: string, toolIds: readonly string[]): void {
    const { personaTools } = tenantSchema;
    this.tenantDb.delete(personaTools).where(eq(personaTools.personaId, personaId)).run();
    toolIds.forEach((toolId, position) => {
      this.tenantDb.insert(personaTools).values({ personaId, position, toolId }).run();
    });
  }

  private writeMaxIdle(personaId: string, maxIdleSeconds: number): void {
    const { personaMaxIdle } = tenantSchema;
    this.tenantDb
      .insert(personaMaxIdle)
      .values({ personaId, maxIdleSeconds })
      .onConflictDoUpdate({ target: personaMaxIdle.personaId, set: { maxIdleSeconds } })
      .run();
  }

  private writeSecretSets(personaId: string, ids: readonly string[]): void {
    const { personaSecretSets: bindings } = tenantSchema;
    const held = this.personaSecretSets(personaId).map(({ secretSetId }) => secretSetId);
    for (const id of held.filter((id) => !ids.includes(id))) {
      this.tenantDb
        .delete(bindings)
        .where(and(eq(bindings.personaId, personaId), eq(bindings.secretSetId, id)))
        .run();
    }
    for (const secretSetId of ids.filter((id) => !held.includes(id))) {
      this.tenantDb.insert(bindings).values({ personaId, secretSetId }).run();
    }
  }

  private namedSets(ids: readonly string[]): SecretSetBinding[] {
    const { secretSets } = tenantSchema;
    return this.tenantDb
      .select({ secretSetId: secretSets.secretSetId, name: secretSets.name })
      .from(secretSets)
      .where(inJsonList(secretSets.secretSetId, ids))
      .orderBy(secretSets.name)
      .all();
  }

  #readPersonaSecretKeys({ tenantId, personaId }: TenantInput<"readPersonaSecretKeys">): PersonaSecretRead {
    const persona = this.getPersona(tenantId, personaId);
    if (persona === null) return { kind: "PersonaNotFound" };
    const union = this.secretUnionKeys(this.personaSecretSets(personaId));
    return union.kind === "Resolved" ? { ...union, persona } : union;
  }

  #readSecretSetKeys(ids: string[]): SecretSetKeysRead {
    const sets = this.namedSets(ids);
    const missing = ids.find((id) => !sets.some(({ secretSetId }) => secretSetId === id));
    return missing === undefined ? this.secretUnionKeys(sets) : { kind: "NotFound", secretSetId: missing };
  }

  private legacySetRefusal(persona: StoredPersona): PersonaWriteRefusal & { reason: "SecretSetIdsRequired" } {
    const names = this.personaSecretSets(persona.personaId).map(({ name }) => name);
    return {
      ok: false,
      reason: "SecretSetIdsRequired",
      detail: legacySetsDetail(persona.name, names),
    };
  }

  private insertPersona(tenantId: string, personaId: string, persona: PersonaWrite, now: number): void {
    const { personas } = tenantSchema;
    this.tenantDb
      .insert(personas)
      .values({
        personaId,
        tenantId,
        name: persona.name,
        harness: persona.harness,
        boxMemoryMib: persona.boxMemoryMib,
        boxDiskMib: persona.boxDiskMib,
        boxRetention: persona.boxRetention,
        tumpelMcp: persona.tumpelMcp ? 1 : 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    this.writeSecretSets(personaId, persona.secretSetIds);
    this.writeFiles(personaId, persona.files, now);
    this.writeConnectors(personaId, persona.connectorIds);
    this.writeTools(personaId, persona.toolIds ?? []);
    if (persona.maxIdleSeconds !== undefined) this.writeMaxIdle(personaId, persona.maxIdleSeconds);
    if (persona.sessionLifecycle !== undefined)
      writePersonaTimeouts(this.tenantDb, personaId, persona.sessionLifecycle);
  }

  private editPersona(current: StoredPersona, patch: PersonaPatch, ids: readonly string[], now: number): void {
    const { personaId, tenantId } = current;
    const merged = { ...current, ...patch };
    const { personas } = tenantSchema;
    this.tenantDb
      .update(personas)
      .set({
        name: merged.name,
        boxMemoryMib: merged.boxMemoryMib ?? BoxMemoryLimit.DefaultMib,
        boxDiskMib: merged.boxDiskMib ?? BoxDiskLimit.DefaultMib,
        boxRetention: merged.boxRetention,
        tumpelMcp: merged.tumpelMcp ? 1 : 0,
        updatedAt: now,
      })
      .where(and(eq(personas.tenantId, tenantId), eq(personas.personaId, personaId)))
      .run();
    if (patch.secretSetId !== undefined || patch.secretSetIds !== undefined) this.writeSecretSets(personaId, ids);
    if (patch.connectorIds !== undefined) this.writeConnectors(personaId, patch.connectorIds);
    if (patch.toolIds !== undefined) this.writeTools(personaId, patch.toolIds);
    if (patch.files !== undefined) this.writeFiles(personaId, patch.files, now);
    if (patch.maxIdleSeconds !== undefined) this.writeMaxIdle(personaId, patch.maxIdleSeconds);
    if (patch.sessionLifecycle !== undefined) writePersonaTimeouts(this.tenantDb, personaId, patch.sessionLifecycle);
  }

  private sessionLifecycleRead(): TenantResult<"readSessionLifecycle">["lifecycle"] {
    return { timeouts: tenantTimeouts(this.tenantDb), resolved: this.resolvedLifecycle(null) };
  }

  private setSessionLifecycle(timeouts: LifecycleTimeouts): TenantResult<"setSessionLifecycle">["lifecycle"] {
    writeTenantTimeouts(this.tenantDb, timeouts);
    return this.sessionLifecycleRead();
  }

  private turnNotRunningRefusal(caller: Extract<RequestCaller, { kind: "Turn" }>): string | null {
    const turn = this.records.turn(caller.turnId);
    if (turn?.state === "Running" && turn.sessionId === caller.sessionId) return null;
    return `Turn ${caller.turnId} is no longer running.`;
  }

  private secretSetOwnerRefusal(
    caller: Extract<RequestCaller, { kind: "Turn" }>,
    name: string,
    originSessionId: string | null,
  ): string | null {
    if (originSessionId === null) return `Secret set "${name}" is owned by a person.`;
    if (originSessionId !== caller.sessionId) {
      return `Secret set "${name}" is owned by session ${originSessionId}.`;
    }
    return null;
  }

  private secretSetWriteRefusal(
    caller: RequestCaller,
    secretSetId: string,
  ): Extract<TenantResult<"setSecretMember">["set"], { kind: "SetNotFound" | "Forbidden" }> | null {
    if (caller.kind === "Turn") {
      const ended = this.turnNotRunningRefusal(caller);
      if (ended !== null) return { kind: "Forbidden", detail: ended };
    }
    if (caller.kind !== "Turn") return this.hasSecretSet(secretSetId) ? null : { kind: "SetNotFound" };
    const { secretSets, secretSetOrigins } = tenantSchema;
    const set = this.tenantDb
      .select({ name: secretSets.name, originSessionId: secretSetOrigins.originSessionId })
      .from(secretSets)
      .leftJoin(secretSetOrigins, eq(secretSetOrigins.secretSetId, secretSets.secretSetId))
      .where(eq(secretSets.secretSetId, secretSetId))
      .get();
    if (set === undefined) return { kind: "SetNotFound" };
    const detail = this.secretSetOwnerRefusal(caller, set.name, set.originSessionId);
    return detail === null ? null : { kind: "Forbidden", detail };
  }

  private attachRefusal(
    caller: RequestCaller,
    changedIds: readonly string[],
  ): (PersonaWriteRefusal & { reason: "Forbidden" }) | null {
    if (caller.kind !== "Turn") return null;
    const ended = this.turnNotRunningRefusal(caller);
    if (ended !== null) return { ok: false, reason: "Forbidden", detail: ended };
    if (changedIds.length === 0) return null;
    const { secretSets, secretSetOrigins } = tenantSchema;
    const changed = this.tenantDb
      .select({
        secretSetId: secretSets.secretSetId,
        name: secretSets.name,
        originSessionId: secretSetOrigins.originSessionId,
      })
      .from(secretSets)
      .leftJoin(secretSetOrigins, eq(secretSetOrigins.secretSetId, secretSets.secretSetId))
      .where(inJsonList(secretSets.secretSetId, changedIds))
      .all();
    const changedById = new Map(changed.map((set) => [set.secretSetId, set]));
    for (const id of changedIds) {
      const set = changedById.get(id);
      if (set === undefined) continue;
      const detail = this.secretSetOwnerRefusal(caller, set.name, set.originSessionId);
      if (detail !== null) return { ok: false, reason: "Forbidden", detail };
    }
    return null;
  }

  protected createPersona(
    tenantId: string,
    caller: RequestCaller,
    persona: PersonaWrite,
    now: number,
  ): TenantResult<"createPersona">["written"] {
    const personaId = newId();
    const written = uniquely(() =>
      this.records.transaction(() => {
        const forbidden = this.attachRefusal(caller, persona.secretSetIds);
        if (forbidden !== null) return forbidden;
        const union = this.secretUnion(this.namedSets(persona.secretSetIds));
        if (union.kind !== "Resolved") return { ok: false as const, reason: union.reason, detail: union.detail };
        this.insertPersona(tenantId, personaId, persona, now);
        const created = this.getPersona(tenantId, personaId);
        if (created === null) throw new Error(`persona ${personaId} was created and then not found`);
        return { ok: true as const, value: created };
      }),
    );
    return written.ok ? written.value : written;
  }

  protected patchPersona(
    tenantId: string,
    caller: RequestCaller,
    personaId: string,
    patch: PersonaPatch,
    role: TenantInput<"patchPersona">["role"],
    now: number,
  ): TenantResult<"patchPersona">["written"] {
    const written = uniquely(() =>
      this.records.transaction(() => {
        const current = this.getPersona(tenantId, personaId);
        if (current === null) return { ok: true as const, value: null };
        const { toolIds } = patch;
        if (role !== "Owner" && toolIds !== undefined && !sameList(toolIds, current.toolIds)) {
          return { ok: false as const, reason: "ToolsOwnerRequired" as const };
        }
        const ids = secretSetIdsOf(current.secretSetIds, patch);
        if (ids === "SecretSetIdsRequired") return this.legacySetRefusal(current);
        const added = ids.filter((id) => !current.secretSetIds.includes(id));
        const removed = current.secretSetIds.filter((id) => !ids.includes(id));
        const forbidden = this.attachRefusal(caller, [...added, ...removed]);
        if (forbidden !== null) return forbidden;
        const union = this.secretUnion(this.namedSets(ids));
        if (union.kind !== "Resolved") return { ok: false as const, reason: union.reason, detail: union.detail };
        if (patch.tumpelMcp === false) {
          const subscriptionIds = this.personaCrewSubscriptionIds(personaId);
          if (subscriptionIds.length > 0) {
            return { kind: "PersonaHasCrewSubscriptions" as const, personaId, subscriptionIds };
          }
        }
        this.editPersona(current, patch, ids, now);
        return { ok: true as const, value: this.getPersona(tenantId, personaId) };
      }),
    );
    return written.ok ? written.value : written;
  }

  protected patchPersonaFiles(
    tenantId: string,
    personaId: string,
    expectedFiles: readonly StoredFile[],
    files: StoredFile[],
    now: number,
  ): { ok: true; value: StoredPersona | null } | { ok: false; reason: "FilesChanged" } {
    const key = (held: readonly StoredFile[]) =>
      JSON.stringify(held.map(({ path, mediaType, digest, sizeBytes }) => [path, mediaType, digest, sizeBytes]).sort());
    return this.records.transaction(() => {
      const current = this.getPersona(tenantId, personaId);
      if (current === null) return { ok: true, value: null };
      if (key(current.files) !== key(expectedFiles)) return { ok: false, reason: "FilesChanged" };
      this.editPersona(current, { files }, current.secretSetIds, now);
      return { ok: true, value: this.getPersona(tenantId, personaId) };
    });
  }

  protected async deletePersona(tenantId: string, personaId: string): Promise<PersonaDeleted> {
    const sessions = this.records
      .openSessions()
      .filter((session) => session.personaId === personaId && !["Failed", "Archived"].includes(session.state))
      .sort((a, b) => a.createdAt - b.createdAt || (a.sessionId < b.sessionId ? -1 : 1))
      .map(({ sessionId }) => sessionId);
    if (sessions.length > 0) return { kind: "InUse", sessions };
    const crews = this.crewsHolding(personaId);
    if (crews.length > 0) return { kind: "InCrew", crews };
    if (!this.deletePersonaRow(tenantId, personaId)) return { kind: "NotFound" };
    return { kind: "Deleted" };
  }

  private deletePersonaRow(tenantId: string, personaId: string): boolean {
    const { personas } = tenantSchema;
    return (
      this.tenantDb
        .delete(personas)
        .where(and(eq(personas.tenantId, tenantId), eq(personas.personaId, personaId)))
        .returning({ personaId: personas.personaId })
        .all().length > 0
    );
  }

  private readSecretSet(tenantId: string, row: SecretSetRow): Extract<SecretSetRead, { kind: "Found" | "Unreadable" }> {
    const { secretSetId, name, createdAt, updatedAt } = row;
    const stored = storedKeys(memberRows(this.tenantDb, secretSetId));
    if (stored.kind === "Unreadable") {
      return { kind: "Unreadable", secretSetId, name, member: stored.name, detail: stored.detail };
    }
    return {
      kind: "Found",
      secretSet: SecretSetSchema.parse({ secretSetId, tenantId, name, keys: stored.keys, createdAt, updatedAt }),
    };
  }

  private listSecretSets({
    tenantId,
    search,
    order = DEFAULT_SECRET_SET_ORDER,
    limit = 100,
    after,
    withTotal,
  }: TenantInput<"listSecretSets">): TenantResult<"listSecretSets">["read"] {
    const { secretExpiries, secretSets: sets, secretValues: members } = tenantSchema;
    const db = this.tenantDb;
    const soonest = db
      .select({
        secretSetId: secretExpiries.secretSetId,
        expiresAt: sql<number>`min(${epochMillis(secretExpiries.expiresAt)})`.as("soonest_expiry_at"),
      })
      .from(secretExpiries)
      .groupBy(secretExpiries.secretSetId)
      .as("soonest");
    const field = orderedBy(order, SECRET_SET_ORDER);
    const key =
      field === "name"
        ? sql`${sets.name} COLLATE NOCASE`
        : field === "expiresAt"
          ? sql`coalesce(${soonest.expiresAt}, ${absentKey(order)})`
          : sets[field];
    const descending = order.endsWith("Descending");
    const sort = descending ? desc : asc;
    const compare = descending ? lt : gt;
    const position = after === undefined ? null : secretSetCursor(after, order);
    const cursor =
      position === null
        ? undefined
        : compare(sql`(${key}, ${sets.secretSetId})`, sql`(${position.key}, ${position.secretSetId})`);
    const matches =
      search === undefined
        ? undefined
        : or(
            sql`instr(lower(${sets.name}), lower(${search})) > 0`,
            exists(
              db
                .select({ name: members.name })
                .from(members)
                .where(
                  and(
                    eq(members.secretSetId, sets.secretSetId),
                    sql`instr(lower(${members.name}), lower(${search})) > 0`,
                  ),
                ),
            ),
          );
    const rows = db
      .select({ ...getTableColumns(sets), expiresAt: soonest.expiresAt })
      .from(sets)
      .leftJoin(soonest, eq(soonest.secretSetId, sets.secretSetId))
      .where(and(matches, cursor))
      .orderBy(sort(key), sort(sets.secretSetId))
      .limit(limit + 1)
      .all();
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    const secretSets: SecretSet[] = [];
    for (const row of rows) {
      const read = this.readSecretSet(tenantId, row);
      if (read.kind === "Unreadable") return read;
      secretSets.push(read.secretSet);
    }
    const last = rows.at(-1);
    const nextCursor =
      hasMore && last !== undefined ? `${order}:${last.secretSetId}:${last[field] ?? absentKey(order)}` : null;
    const total = withTotal ? db.select({ total: count() }).from(sets).where(matches).get()?.total : undefined;
    return { kind: "Read", secretSets, nextCursor, total };
  }

  protected getSecretSet(tenantId: string, secretSetId: string): SecretSetRead {
    const { secretSets } = tenantSchema;
    const row = this.tenantDb.select().from(secretSets).where(eq(secretSets.secretSetId, secretSetId)).get();
    return row === undefined ? { kind: "NotFound" } : this.readSecretSet(tenantId, row);
  }

  private rewrittenSecretSet(tenantId: string, secretSetId: string): SecretSet {
    const read = this.getSecretSet(tenantId, secretSetId);
    if (read.kind !== "Found") throw new Error(`secret set ${secretSetId} was written and then read back ${read.kind}`);
    return read.secretSet;
  }

  private async sealMembers(secretSetId: string, secrets: readonly SecretMember[]): Promise<SealedMember[]> {
    if (secrets.length === 0) return [];
    const dataKey = await this.dataKey();
    const sealed: SealedMember[] = [];
    for (const member of secrets) {
      sealed.push({
        member,
        sealed: await seal(dataKey, member.value, sealContext(secretSetId, member.name)),
      });
    }
    return sealed;
  }

  private writeGitHubUser(secretSetId: string, githubUser: GitHubUser | null, now: number): void {
    const { secretSetGithubUsers } = tenantSchema;
    this.tenantDb.delete(secretSetGithubUsers).where(eq(secretSetGithubUsers.secretSetId, secretSetId)).run();
    if (githubUser === null) return;
    this.tenantDb
      .insert(secretSetGithubUsers)
      .values({ secretSetId, githubUserId: githubUser.githubUserId, login: githubUser.login, createdAt: now })
      .run();
  }

  private writeMember(
    secretSetId: string,
    { member, sealed, kept }: SealedMember,
    now: number,
    revision: number,
  ): void {
    const { secretValues, secretCredentials, secretExpiries } = tenantSchema;
    const { name, kind } = member;
    this.tenantDb
      .insert(secretValues)
      .values({
        secretSetId,
        name,
        kind,
        sealed,
        updatedAt: kept?.updatedAt ?? now,
        revision: kept?.revision ?? revision,
      })
      .run();
    if (kind === "Variable") return;
    this.tenantDb.insert(secretCredentials).values({ secretSetId, name, provider: member.provider }).run();
    if (kind === "ApiKey") return;
    this.tenantDb.insert(secretExpiries).values({ secretSetId, name, expiresAt: member.expiresAt }).run();
  }

  private clearSecretValues(secretSetId: string): void {
    const { secretValues } = tenantSchema;
    this.tenantDb.delete(secretValues).where(eq(secretValues.secretSetId, secretSetId)).run();
  }

  private deleteSecretValue(secretSetId: string, name: string): boolean {
    const { secretValues } = tenantSchema;
    return (
      this.tenantDb
        .delete(secretValues)
        .where(and(eq(secretValues.secretSetId, secretSetId), eq(secretValues.name, name)))
        .returning({ name: secretValues.name })
        .all().length > 0
    );
  }

  private writeSecrets(
    secretSetId: string,
    secrets: readonly SealedMember[],
    githubUser: GitHubUser | null,
    now: number,
    revision: number,
  ): void {
    this.clearSecretValues(secretSetId);
    this.writeGitHubUser(secretSetId, githubUser, now);
    for (const member of secrets) this.writeMember(secretSetId, member, now, revision);
  }

  private insertSecretSet(secretSetId: string, name: string, now: number): void {
    this.tenantDb.insert(tenantSchema.secretSets).values({ secretSetId, name, createdAt: now, updatedAt: now }).run();
  }

  protected async createSecretSet(
    tenantId: string,
    caller: RequestCaller,
    secretSet: SecretSetWrite,
    githubUser: GitHubUser | null,
    now: number,
  ): Promise<TenantResult<"createSecretSet">["written"]> {
    if (caller.kind === "Turn") {
      const ended = this.turnNotRunningRefusal(caller);
      if (ended !== null) return { kind: "Forbidden", detail: ended };
    }
    const secretSetId = newId();
    const sealed = await this.sealMembers(secretSetId, secretSet.secrets);
    const written = uniquely(() =>
      this.records.transaction(() => {
        if (caller.kind === "Turn") {
          const ended = this.turnNotRunningRefusal(caller);
          if (ended !== null) return { kind: "Forbidden" as const, detail: ended };
        }
        this.insertSecretSet(secretSetId, secretSet.name, now);
        if (caller.kind === "Turn") {
          this.tenantDb
            .insert(tenantSchema.secretSetOrigins)
            .values({ secretSetId, originSessionId: caller.sessionId, originTurnId: caller.turnId })
            .run();
        }
        this.writeSecrets(secretSetId, sealed, githubUser, now, 0);
        return null;
      }),
    );
    if (!written.ok) return written;
    if (written.value !== null) return written.value;
    return { ok: true, value: this.rewrittenSecretSet(tenantId, secretSetId) };
  }

  protected async updateSecretSet(
    tenantId: string,
    secretSetId: string,
    change: SecretSetChange,
    githubUser: GitHubUser | null,
    now: number,
  ): Promise<SecretSetUpdated> {
    if (!this.hasSecretSet(secretSetId)) return { kind: "SetNotFound" };
    const plan = planUpdate(memberRows(this.tenantDb, secretSetId), change.secrets);
    if (plan.kind !== "Planned") return plan;
    const sealed = await this.sealPlanned(secretSetId, plan.members);
    const written = uniquely(() =>
      this.records.transaction(() => {
        const revision = this.writtenRevision(secretSetId, change.name, now);
        if (revision === undefined) return false;
        this.clearSecretValues(secretSetId);
        if (!plan.keepsGitHubUser) this.writeGitHubUser(secretSetId, githubUser, now);
        for (const member of sealed) this.writeMember(secretSetId, member, now, revision);
        return true;
      }),
    );
    if (!written.ok) return { kind: "Conflict", constraint: written.constraint };
    if (!written.value) return { kind: "SetNotFound" };
    return { kind: "Updated", secretSet: this.rewrittenSecretSet(tenantId, secretSetId) };
  }

  protected async patchSecretSet(
    tenantId: string,
    secretSetId: string,
    patch: SecretSetPatch,
    githubUser: GitHubUser | null,
    now: number,
  ): Promise<SecretSetUpdated> {
    if (!this.hasSecretSet(secretSetId)) return { kind: "SetNotFound" };
    const listed = patch.secrets ?? [];
    const plan = planUpdate(memberRows(this.tenantDb, secretSetId), listed);
    if (plan.kind !== "Planned") return plan;
    const sealed = await this.sealPlanned(secretSetId, plan.members);
    const sources = listed.map((member) => member.previousName ?? member.name);
    const token = listed.some((member) => member.name === REPOSITORY_TOKEN || member.previousName === REPOSITORY_TOKEN);
    const written = uniquely(() =>
      this.records.transaction(() => {
        const revision = this.writtenRevision(secretSetId, patch.name ?? null, now);
        if (revision === undefined) return false;
        for (const name of sources) {
          this.deleteSecretValue(secretSetId, name);
        }
        if (token && !plan.keepsGitHubUser) {
          this.writeGitHubUser(secretSetId, githubUser, now);
        }
        for (const member of sealed) this.writeMember(secretSetId, member, now, revision);
        return true;
      }),
    );
    if (!written.ok) return { kind: "Conflict", constraint: written.constraint };
    if (!written.value) return { kind: "SetNotFound" };
    return { kind: "Updated", secretSet: this.rewrittenSecretSet(tenantId, secretSetId) };
  }

  private async sealPlanned(secretSetId: string, members: readonly PlannedMember[]): Promise<SealedMember[]> {
    const dataKey = await this.dataKey();
    const sealed: SealedMember[] = [];
    for (const planned of members) {
      if (planned.kind === "Written") {
        const { member } = planned;
        sealed.push({
          member,
          sealed: await seal(dataKey, member.value, sealContext(secretSetId, member.name)),
        });
        continue;
      }
      const { update, from } = planned;
      if (from.name === update.name) {
        sealed.push({
          member: update,
          sealed: from.sealed,
          kept: { updatedAt: from.updated_at, revision: from.revision },
        });
        continue;
      }
      const value = await unseal(dataKey, from.sealed, sealContext(secretSetId, from.name));
      const member = memberWith(update, value);
      sealed.push({
        member,
        sealed: await seal(dataKey, value, sealContext(secretSetId, member.name)),
      });
    }
    return sealed;
  }

  protected async setSecretMember(
    tenantId: string,
    caller: RequestCaller,
    secretSetId: string,
    member: SecretMember,
    githubUser: GitHubUser | null,
    now: number,
  ): Promise<SecretMemberSet> {
    const precheck = this.secretSetWriteRefusal(caller, secretSetId);
    if (precheck !== null) return precheck;
    const sealed = await this.sealMembers(secretSetId, [member]);
    const written = uniquely(() =>
      this.records.transaction(() => {
        const refused = this.secretSetWriteRefusal(caller, secretSetId);
        if (refused !== null) return refused;
        this.deleteSecretValue(secretSetId, member.name);
        const revision = this.nextRevision(secretSetId, now);
        for (const each of sealed) this.writeMember(secretSetId, each, now, revision);
        if (member.name === REPOSITORY_TOKEN) this.writeGitHubUser(secretSetId, githubUser, now);
        return null;
      }),
    );
    if (!written.ok) return { kind: "Conflict", constraint: written.constraint };
    if (written.value !== null) return written.value;
    const read = this.getSecretSet(tenantId, secretSetId);
    if (read.kind === "Found") return { kind: "Set", secretSet: read.secretSet };
    return read.kind === "NotFound" ? { kind: "SetNotFound" } : read;
  }

  protected removeSecretMember(
    tenantId: string,
    caller: RequestCaller,
    secretSetId: string,
    name: string,
    now: number,
  ): SecretMemberRemoved {
    const outcome = this.records.transaction(() => {
      const refused = this.secretSetWriteRefusal(caller, secretSetId);
      if (refused !== null) return refused;
      if (!this.deleteSecretValue(secretSetId, name)) return { kind: "Done" as const, removed: false };
      if (name === REPOSITORY_TOKEN) this.writeGitHubUser(secretSetId, null, now);
      this.nextRevision(secretSetId, now);
      return { kind: "Done" as const, removed: true };
    });
    if (outcome.kind !== "Done") return outcome;
    const read = this.getSecretSet(tenantId, secretSetId);
    if (read.kind === "NotFound") return { kind: "SetNotFound" };
    if (read.kind === "Unreadable") return read;
    return outcome.removed ? { kind: "Removed", secretSet: read.secretSet } : { kind: "MemberNotFound" };
  }

  private openSessions(): { sessionId: string; personaId: string }[] {
    const { queuedStarts } = tenantSchema;
    const queued = this.tenantDb
      .select({
        sessionId: queuedStarts.sessionId,
        personaId: sql<string>`json_extract(${queuedStarts.input}, '$.input.start.personaId')`,
      })
      .from(queuedStarts)
      .all();
    return [
      ...this.records.openSessions().filter(({ state }) => !["Failed", "Archived"].includes(state)),
      ...queued,
    ].map(({ sessionId, personaId }) => ({ sessionId, personaId }));
  }

  private onboardedSecretSetIds(): string[] {
    const { prebuildConfigurationSecretSets } = tenantSchema;
    return this.tenantDb
      .selectDistinct({ secretSetId: prebuildConfigurationSecretSets.secretSetId })
      .from(prebuildConfigurationSecretSets)
      .all()
      .map(({ secretSetId }) => secretSetId);
  }

  protected deleteSecretSet(secretSetId: string): SecretSetDeleted {
    const { personas: persona, personaSecretSets: bindings } = tenantSchema;
    const personas = this.tenantDb
      .select({ name: persona.name })
      .from(bindings)
      .innerJoin(persona, eq(persona.personaId, bindings.personaId))
      .where(eq(bindings.secretSetId, secretSetId))
      .orderBy(persona.name)
      .all()
      .map(({ name }) => name);
    if (personas.length > 0) return { kind: "InUse", personas };
    const arbiters = this.arbitersNaming(secretSetId);
    if (arbiters.length > 0) return { kind: "ArbiterInUse", arbiters };
    const { prebuildConfigurationSecretSets } = tenantSchema;
    const prebuildConfigurationIds = this.tenantDb
      .select({ id: prebuildConfigurationSecretSets.prebuildConfigurationId })
      .from(prebuildConfigurationSecretSets)
      .where(eq(prebuildConfigurationSecretSets.secretSetId, secretSetId))
      .all()
      .map(({ id }) => id);
    if (prebuildConfigurationIds.length > 0) return { kind: "Onboarded", prebuildConfigurationIds };
    return this.deleteSecretSetRow(secretSetId) ? { kind: "Deleted" } : { kind: "NotFound" };
  }

  private deleteSecretSetRow(secretSetId: string): boolean {
    const { secretSets } = tenantSchema;
    return (
      this.tenantDb
        .delete(secretSets)
        .where(eq(secretSets.secretSetId, secretSetId))
        .returning({ secretSetId: secretSets.secretSetId })
        .all().length > 0
    );
  }

  protected hasSecretSet(secretSetId: string): boolean {
    const { secretSets } = tenantSchema;
    return (
      this.tenantDb
        .select({ secretSetId: secretSets.secretSetId })
        .from(secretSets)
        .where(eq(secretSets.secretSetId, secretSetId))
        .get() !== undefined
    );
  }

  private writeConfig(
    tenantId: string,
    write: ConfigWrite,
    sealed: Map<string, SealedMember[]>,
    now: number,
  ): TriggerRouteDelta {
    switch (write.kind) {
      case "CreateSecretSet":
        this.insertSecretSet(write.secretSetId, write.secretSet.name, now);
        this.writeSecrets(write.secretSetId, sealedOf(sealed, write.secretSetId), write.githubUser, now, 0);
        return null;
      case "RewriteSecretSet": {
        const revision = this.writtenRevision(write.secretSetId, write.secretSet.name, now);
        if (revision === undefined) throw new Error(`secret set ${write.secretSetId} vanished during a config apply`);
        this.writeSecrets(write.secretSetId, sealedOf(sealed, write.secretSetId), write.githubUser, now, revision);
        return null;
      }
      case "DeleteSecretSet":
        this.deleteSecretSetRow(write.secretSetId);
        return null;
      case "CreatePersona":
        this.insertPersona(tenantId, newId(), write.persona, now);
        return null;
      case "UpdatePersona": {
        const current = this.getPersona(tenantId, write.personaId);
        if (current === null) throw new Error(`persona ${write.personaId} vanished during apply`);
        const ids = secretSetIdsOf(current.secretSetIds, write.persona);
        if (ids === "SecretSetIdsRequired") throw new Error(this.legacySetRefusal(current).detail);
        this.editPersona(current, write.persona, ids, now);
        return null;
      }
      case "DeletePersona":
        this.deletePersonaRow(tenantId, write.personaId);
        return null;
      case "CreateTrigger":
        return this.writeConfigTrigger(tenantId, null, write.trigger, write.principalId, now);
      case "UpdateTrigger":
        return this.writeConfigTrigger(tenantId, write.triggerId, write.trigger, write.principalId, now);
      case "DeleteTrigger":
        return this.deleteConfigTrigger(write.triggerId);
      case "CreateArbiter":
        this.insertArbiter(tenantId, newId(), write.arbiter, now);
        return null;
      case "UpdateArbiter":
        this.editArbiter(tenantId, write.arbiterId, write.arbiter, now);
        return null;
      case "DeleteArbiter": {
        const deleted = this.deleteArbiter(tenantId, write.arbiterId);
        if (deleted.kind === "InCrew") {
          throw new Error(`arbiter ${write.arbiterId} is still picked by crews ${deleted.crews.join(", ")}`);
        }
        return null;
      }
      case "CreateCrew":
        this.writeConfigCrew(tenantId, null, write.crew, now);
        return null;
      case "UpdateCrew":
        this.writeConfigCrew(tenantId, write.crewId, write.crew, now);
        return null;
      case "DeleteCrew":
        this.deleteCrew(tenantId, write.crewId);
        return null;
      case "SetSessionLifecycle":
        writeTenantTimeouts(this.tenantDb, write.timeouts);
        return null;
    }
  }

  private deletedDuringApply(tenantId: string, writes: ConfigWrite[]): string | null {
    const created = new Set(writes.flatMap((write) => (write.kind === "CreateSecretSet" ? [write.secretSetId] : [])));
    const createdArbiters = new Set(
      writes.flatMap((write) => (write.kind === "CreateArbiter" ? [write.arbiter.name] : [])),
    );
    for (const write of writes) {
      if (write.kind === "CreatePersona" || write.kind === "UpdatePersona") {
        const ids =
          write.persona.secretSetIds ??
          ("secretSetId" in write.persona && write.persona.secretSetId !== undefined
            ? [write.persona.secretSetId]
            : []);
        const missing = ids.find((id) => !created.has(id) && !this.hasSecretSet(id));
        if (missing !== undefined) return `secret set ${missing}`;
      }
      if (write.kind === "RewriteSecretSet" && !this.hasSecretSet(write.secretSetId)) {
        return `secret set ${write.secretSetId}`;
      }
      if (write.kind === "UpdatePersona" && this.getPersona(tenantId, write.personaId) === null) {
        return `persona ${write.personaId}`;
      }
      if (write.kind === "UpdateTrigger" && this.getTrigger(tenantId, write.triggerId) === null) {
        return `trigger ${write.triggerId}`;
      }
      if (write.kind === "CreateArbiter" || write.kind === "UpdateArbiter") {
        const { secretSetId } = write.arbiter;
        if (!created.has(secretSetId) && !this.hasSecretSet(secretSetId)) return `secret set ${secretSetId}`;
      }
      if (write.kind === "UpdateArbiter" && this.getArbiter(tenantId, write.arbiterId) === null) {
        return `arbiter ${write.arbiterId}`;
      }
      if (write.kind === "UpdateCrew" && this.getCrew(tenantId, write.crewId) === null) {
        return `crew ${write.crewId}`;
      }
      if (write.kind === "CreateCrew" || write.kind === "UpdateCrew") {
        const { picker } = write.crew;
        if (
          picker.kind === "Arbiter" &&
          !createdArbiters.has(picker.arbiterName) &&
          this.arbiterNamed(tenantId, picker.arbiterName) === null
        ) {
          return `arbiter ${picker.arbiterName}`;
        }
      }
    }
    return null;
  }

  private configBindingRefusal(
    tenantId: string,
    writes: ConfigWrite[],
  ): Extract<ConfigApplied, { kind: "PersonaRefused" }> | null {
    const changed = new Map(
      writes.flatMap((write) =>
        write.kind === "CreateSecretSet" || write.kind === "RewriteSecretSet"
          ? [[write.secretSetId, write.secretSet] as const]
          : [],
      ),
    );
    for (const write of writes) {
      if (write.kind !== "CreatePersona" && write.kind !== "UpdatePersona") continue;
      const current = write.kind === "UpdatePersona" ? this.getPersona(tenantId, write.personaId) : null;
      const ids = secretSetIdsOf(current?.secretSetIds ?? [], write.persona);
      if (ids === "SecretSetIdsRequired") {
        if (current === null) throw new Error("a persona's held secret sets require a persona");
        return { kind: "PersonaRefused", reason: ids, detail: this.legacySetRefusal(current).detail };
      }
      const held = this.namedSets(ids.filter((id) => !changed.has(id)));
      const names = [
        ...held,
        ...ids.flatMap((secretSetId) => {
          const set = changed.get(secretSetId);
          return set === undefined ? [] : [{ secretSetId, name: set.name }];
        }),
      ];
      const union = resolveSecretUnion<{ name: string; provider: string | null }>(names, ({ secretSetId }) => {
        const set = changed.get(secretSetId);
        if (set === undefined) return memberRows(this.tenantDb, secretSetId);
        return set.secrets.map((member) => ({
          name: member.name,
          provider: member.kind === "Variable" ? null : member.provider,
        }));
      });
      if (union.kind !== "Resolved") {
        return {
          kind: "PersonaRefused",
          reason: union.reason,
          detail: `Persona "${write.persona.name}": ${union.detail}`,
        };
      }
    }
    return null;
  }

  protected async applyConfig(tenantId: string, writes: ConfigWrite[], now: number): Promise<ConfigApplied> {
    const sealed = new Map<string, SealedMember[]>();
    for (const write of writes) {
      if (write.kind !== "CreateSecretSet" && write.kind !== "RewriteSecretSet") continue;
      sealed.set(write.secretSetId, await this.sealMembers(write.secretSetId, write.secretSet.secrets));
    }
    const deleted = this.deletedDuringApply(tenantId, writes);
    if (deleted !== null) return { kind: "Deleted", resource: deleted };
    const open = this.openSessions();
    for (const write of writes) {
      if (write.kind !== "DeletePersona") continue;
      const held = open.filter((session) => session.personaId === write.personaId);
      if (held.length > 0) {
        return { kind: "PersonaInUse", personaId: write.personaId, sessions: held.map(({ sessionId }) => sessionId) };
      }
    }
    const changedCrews = new Set(
      writes.flatMap((write) => (write.kind === "UpdateCrew" || write.kind === "DeleteCrew" ? [write.crewId] : [])),
    );
    for (const write of writes) {
      if (write.kind !== "DeleteArbiter") continue;
      const crews = this.crewsNaming(write.arbiterId, changedCrews);
      if (crews.length > 0) return { kind: "InCrew", arbiterId: write.arbiterId, crews };
    }
    const moved = new Set(
      writes.flatMap((write) =>
        write.kind === "UpdateArbiter" || write.kind === "DeleteArbiter" ? [write.arbiterId] : [],
      ),
    );
    for (const write of writes) {
      if (write.kind !== "DeleteSecretSet") continue;
      const arbiters = this.arbitersNaming(write.secretSetId, moved);
      if (arbiters.length > 0) return { kind: "ArbiterInUse", secretSetId: write.secretSetId, arbiters };
    }
    if (writes.some((write) => write.kind === "CreateTrigger" && this.triggerNameTaken(write.trigger.name))) {
      return { kind: "Conflict", constraint: "triggers.name" };
    }
    const refused = this.configBindingRefusal(tenantId, writes);
    if (refused !== null) return refused;
    const projectedTriggers: Trigger[] = [];
    const droppedRoutes: { triggerId: string; updatedAt?: number }[] = [];
    const written = uniquely(() =>
      this.records.transaction(() => {
        for (const write of writes) {
          const delta = this.writeConfig(tenantId, write, sealed, now);
          if (delta?.kind === "Project") projectedTriggers.push(delta.trigger);
          else if (delta?.kind === "Drop") {
            droppedRoutes.push(
              delta.updatedAt === undefined
                ? { triggerId: delta.triggerId }
                : { triggerId: delta.triggerId, updatedAt: delta.updatedAt },
            );
          }
        }
      }),
    );
    if (!written.ok) return { kind: "Conflict", constraint: written.constraint };
    if (
      writes.some(
        (write) => write.kind === "CreateTrigger" || write.kind === "UpdateTrigger" || write.kind === "DeleteTrigger",
      )
    ) {
      await this.armAlarm();
    }
    return { kind: "Applied", projectedTriggers, droppedRoutes };
  }
}
