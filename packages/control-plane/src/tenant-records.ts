import {
  BoxRetentionSchema,
  DeliveredEventSchema,
  HostArchitectureSchema,
  RepositoryCredentialSourceSchema,
  RequestCallerSchema,
  SessionIssueSchema,
  SessionStateSchema,
  StopFailureSchema,
  SubscriptionPauseReasonSchema,
  SubscriptionSchema,
  TurnFailureSchema,
  TurnImageSchema,
} from "@tumpel/schemas";
import { and, asc, desc, eq, getTableColumns, gt, gte, lt, or, type SQL, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { HarnessResultSchema } from "./compact.ts";
import { type DurableDb, type DurableStorage, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { inJsonList } from "./db/values.ts";
import { DiskImageSchema } from "./releases.ts";

const {
  eventPages,
  queuedStartSubscriptions,
  sessionRecordNames,
  sessionRecords,
  sessionRecordTags,
  subscriptionRecords,
  subscriptionRecordTags,
  triggerEventLastRuns,
  triggerFirings,
  triggers,
  turnRecords,
  wakeSchedules,
  wakeTriggerLastRuns,
} = tenantSchema;

export const everySubscription = (db: DurableDb<typeof tenantSchema>) =>
  unionAll(db.select().from(subscriptionRecords), db.select().from(queuedStartSubscriptions)).as("subscriptions");

const ModelSourceSchema = z.enum(["Call", "Persona", "Harness"]);
const LifecycleStepSchema = z.enum(["Suspend", "Stop", "Archive"]);
const TriggerFiringSchema = z.strictObject({ triggerId: z.string(), deliveryId: z.string() });
const FailureReasonSchema = TurnFailureSchema.shape.reason;

const StoredSnapshotSchema = z.strictObject({
  snapshotId: z.string(),
  boxId: z.string(),
  turnId: z.string(),
  snapshotSeq: z.number(),
  storageKey: z.string(),
  sizeBytes: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
  replaced: z.boolean().optional(),
});

const FailedSnapshotSchema = z.strictObject({
  snapshotId: z.string(),
  boxId: z.string(),
  turnId: z.string(),
  snapshotSeq: z.number(),
  storageKey: z.string(),
  reason: z.string(),
  detail: z.string(),
  failedAt: z.string(),
  createdAt: z.number(),
});

const SnapshotRequestSchema = z.strictObject({
  snapshotId: z.string(),
  boxId: z.string(),
  snapshotSeq: z.number(),
  storageKey: z.string(),
  createdAt: z.number(),
});

const HandoverSchema = z.strictObject({
  credentialHandoverId: z.string(),
  hostId: z.string(),
  variableNames: z.array(z.string()),
  createdAt: z.number(),
  repositoryCredentialSource: RepositoryCredentialSourceSchema,
  holder: z
    .strictObject({
      secretSetId: z.string(),
      memberName: z.string(),
      memberUpdatedAt: z.number(),
      memberRevision: z.number(),
    })
    .optional(),
});

const PrebuildBootSchema = z.strictObject({
  prebuildId: z.string(),
  layerDigest: z.string(),
  keyInputDigest: z.string(),
});

export const SessionDetailsSchema = z.strictObject({
  name: z.string().optional(),
  endpoint: z.string(),
  modelSource: ModelSourceSchema,
  boxRetention: BoxRetentionSchema,
  tags: z.array(z.string()),
  connectorIds: z.array(z.string()),
  newestTurnId: z.string().optional(),
  openTurnIds: z.array(z.string()),
  issue: z.strictObject(SessionIssueSchema.omit({ sessionId: true }).shape).optional(),
  origin: z.strictObject({ sessionId: z.string(), turnId: z.string() }).optional(),
  trigger: TriggerFiringSchema.optional(),
  spineItem: z.string().optional(),
  failure: z.strictObject({ reason: FailureReasonSchema, detail: z.string() }).optional(),
  suspendingBoxId: z.string().optional(),
  stoppedByPerson: z.boolean(),
  due: z.strictObject({ step: LifecycleStepSchema, dueAt: z.number() }).optional(),
  suspendedBox: z.strictObject({ boxId: z.string(), retainedAt: z.number(), lastUsedAt: z.number() }).optional(),
  prebuildOptOut: z.boolean(),
  prebuildAbsence: z.strictObject({ reason: z.string(), detail: z.string(), createdAt: z.number() }).optional(),
  prebuildBoot: PrebuildBootSchema.optional(),
  checkoutDigest: z.string().optional(),
  snapshots: z.array(StoredSnapshotSchema),
  snapshotFailures: z.array(FailedSnapshotSchema),
  stopFailures: z.array(
    z.strictObject({
      stopFailureId: z.string(),
      reason: StopFailureSchema.shape.reason,
      detail: z.string(),
      failedAt: z.string(),
      createdAt: z.number(),
    }),
  ),
  resend: z.strictObject({ turnId: z.string(), resendAt: z.string(), attempts: z.number() }).optional(),
  recallWakes: z.array(
    z.strictObject({ connectorId: z.string(), seq: z.number(), refusal: z.record(z.string(), z.unknown()).optional() }),
  ),
  rateLimitWakes: z.array(z.unknown()),
});

export const TurnDetailsSchema = z.strictObject({
  previousTurnId: z.string().optional(),
  previousHandoverTurnId: z.string().optional(),
  model: z.string(),
  modelSource: ModelSourceSchema,
  goal: z.string().optional(),
  caller: RequestCallerSchema.optional(),
  warning: z.string().optional(),
  image: TurnImageSchema.optional(),
  offeredBoot: z
    .discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("Layer"), layer: PrebuildBootSchema }),
      z.strictObject({ kind: z.literal("Plain"), reason: z.string(), detail: z.string() }),
    ])
    .optional(),
  failure: z
    .strictObject({
      reason: FailureReasonSchema,
      detail: z.string(),
      failedAt: z.string(),
      createdAt: z.number(),
      offered: z.boolean(),
    })
    .optional(),
  foldedInto: z.string().optional(),
  foldedTurnIds: z.array(z.string()),
  cancelRequested: z.boolean(),
  trigger: TriggerFiringSchema.optional(),
  subscription: z
    .strictObject({ subscriptionId: z.string(), composed: z.boolean(), lastEventId: z.number() })
    .optional(),
  idleWakeSubscriptionId: z.string().optional(),
  handovers: z.array(HandoverSchema),
  snapshotRequests: z.array(SnapshotRequestSchema),
  result: HarnessResultSchema.optional(),
});

const BootSchema = z.strictObject({
  boxId: z.string().optional(),
  disk: DiskImageSchema.optional(),
  checkoutDigest: z.string().optional(),
});

const NextBoxSchema = z.strictObject({ memoryMib: z.number().optional() });
const BoxMemorySchema = z.strictObject({ reservedMib: z.number().optional() });
const WorkSchema = z.strictObject({
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
  toolCalls: z.number().optional(),
  failedToolCalls: z.number().optional(),
  answerLineSeq: z.number().optional(),
});
const CancelledBySchema = z.strictObject({ caller: RequestCallerSchema.optional() });
const DeliveredEventsSchema = z.array(DeliveredEventSchema);

export const SubscriptionDetailsSchema = z.strictObject({
  events: z.array(z.string()),
  crewTags: z.array(z.string()),
  spineItem: z.string().optional(),
  pause: z.strictObject({ reason: SubscriptionPauseReasonSchema, pausedAt: z.string() }).optional(),
  end: z.strictObject({ reason: z.string(), endedAt: z.string() }).optional(),
  roomSignalEventId: z.number().optional(),
  idleSignalEventId: z.number().optional(),
  failedDeliveryTurnId: z.string().optional(),
  crewFailuresInARow: z.number(),
  deliveryFailuresInARow: z.number(),
  startRefusalsInARow: z.number(),
  sessionFailure: z
    .strictObject({ reason: FailureReasonSchema, failureCount: z.number(), updatedAt: z.number() })
    .optional(),
  roomWait: z
    .strictObject({
      sized: z.boolean(),
      hostIds: z.array(z.string()),
      sizes: z.array(
        z.strictObject({ architecture: HostArchitectureSchema, boxMemoryMib: z.number(), boxDiskMib: z.number() }),
      ),
    })
    .optional(),
});

export const PrebuildDetailsSchema = z.strictObject({
  layer: z
    .strictObject({
      storageKey: z.string(),
      layerDigest: z.string(),
      layerSizeBytes: z.number(),
      finishedAt: z.string(),
    })
    .optional(),
  failure: z
    .strictObject({ phase: z.string(), detail: z.string(), fix: z.string(), finishedAt: z.string() })
    .optional(),
});
const SubscriptionStateSchema = z.enum(SubscriptionSchema.options.map((option) => option.shape.state.value));
const TurnStateSchema = z.enum(["Offered", "Running", "Completed", "Failed"]);
const TurnPhaseSchema = z.enum(["Waiting", "Offered", "Working", "Snapshotting", "Ended"]);

type Boot = z.infer<typeof BootSchema>;
export type SessionDetails = z.infer<typeof SessionDetailsSchema>;
export type TurnDetails = z.infer<typeof TurnDetailsSchema>;
export type PrebuildDetails = z.infer<typeof PrebuildDetailsSchema>;
export type SubscriptionDetails = z.infer<typeof SubscriptionDetailsSchema>;
export type TriggerFiring = z.infer<typeof TriggerFiringSchema>;
export type DeliveredEvent = z.infer<typeof DeliveredEventSchema>;
export type RequestCaller = z.infer<typeof RequestCallerSchema>;
export type StoredSnapshot = z.infer<typeof StoredSnapshotSchema>;
export type FailedSnapshot = z.infer<typeof FailedSnapshotSchema>;
export type SnapshotRequest = z.infer<typeof SnapshotRequestSchema> & { sessionId: string; turnId: string };

type SessionColumns = Omit<typeof sessionRecords.$inferSelect, "details" | "state">;
type TurnColumns = Omit<typeof turnRecords.$inferSelect, "details" | "state" | "phase">;
type SubscriptionColumns = Omit<typeof subscriptionRecords.$inferSelect, "details" | "state">;

export type SessionRecord = SessionColumns & { state: z.infer<typeof SessionStateSchema>; details: SessionDetails };
export type TurnRecord = TurnColumns & {
  state: z.infer<typeof TurnStateSchema>;
  phase: z.infer<typeof TurnPhaseSchema>;
  details: TurnDetails;
};

export type SubscriptionRecord = SubscriptionColumns & {
  state: z.infer<typeof SubscriptionStateSchema>;
  details: SubscriptionDetails;
};

type Patch<Row extends { details: object }> = {
  [Column in Exclude<keyof Row, "details">]?: Row[Column];
} & { details?: { [Field in keyof Row["details"]]?: Row["details"][Field] | undefined } };

export type SessionPatch = Patch<Omit<SessionRecord, "sessionId" | "isOpen" | "enteredAt">>;
export type TurnPatch = Patch<Omit<TurnRecord, "turnId" | "sessionId" | "isOpen">>;

export type SubscriptionPatch = Patch<Omit<SubscriptionRecord, "subscriptionId" | "sessionId">>;

export type NewSessionRecord = Omit<
  SessionRecord,
  "isOpen" | "enteredAt" | "retainedDiskBytes" | "boot" | "lastTurnId" | "lastTurnState" | "lastTurnAt"
>;
export type NewTurnRecord = Pick<TurnRecord, "turnId" | "sessionId" | "hostId" | "boxId" | "prompt" | "createdAt"> & {
  details: TurnDetails;
};

export type StoredEvent = {
  eventId: number;
  createdAt: number;
  payload: Record<string, unknown>;
  sessionId?: string;
  tags?: string[];
};

export type EventFilter = {
  names?: readonly string[];
  sessionId?: string | undefined;
  triggerId?: string | undefined;
};

export const StoredEventSchema = z.strictObject({
  eventId: z.number(),
  createdAt: z.number(),
  payload: z.record(z.string(), z.unknown()),
  sessionId: z.string().optional(),
  tags: z.array(z.string()).optional(),
});

export const EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const EVENTS_PER_PAGE = 100;
const EVENT_PAGE_BYTES = 256 * 1024;

const IN_FLIGHT: readonly string[] = ["Offered", "Running"];

const NO_LIMIT = -1;

export const UNKNOWN_SESSION_STATES: readonly string[] = ["Starting", "Running", "Idle", "Stopping"];

export const inFlight = ({ state }: { state: string }): boolean => IN_FLIGHT.includes(state);

export const reachedHost = ({ phase, state, details }: TurnRecord): boolean =>
  phase !== "Waiting" && (state !== "Failed" || details.failure?.offered === true);

export const emptySessionDetails = {
  tags: [],
  connectorIds: [],
  openTurnIds: [],
  stoppedByPerson: false,
  prebuildOptOut: false,
  snapshots: [],
  snapshotFailures: [],
  stopFailures: [],
  recallWakes: [],
  rateLimitWakes: [],
} satisfies Partial<SessionDetails>;

export const emptyTurnDetails = {
  foldedTurnIds: [],
  cancelRequested: false,
  handovers: [],
  snapshotRequests: [],
} satisfies Partial<TurnDetails>;

const toSessionRecord = (row: typeof sessionRecords.$inferSelect): SessionRecord => ({
  ...row,
  state: SessionStateSchema.parse(row.state),
  details: SessionDetailsSchema.parse(JSON.parse(row.details)),
});

const toTurnRecord = (row: typeof turnRecords.$inferSelect): TurnRecord => ({
  ...row,
  state: TurnStateSchema.parse(row.state),
  phase: TurnPhaseSchema.parse(row.phase),
  details: TurnDetailsSchema.parse(JSON.parse(row.details)),
});

export const toSubscriptionRecord = (row: typeof subscriptionRecords.$inferSelect): SubscriptionRecord => ({
  ...row,
  state: SubscriptionStateSchema.parse(row.state),
  details: SubscriptionDetailsSchema.parse(JSON.parse(row.details)),
});

const patched = <Row extends { details: object }>(row: Row, patch: { details?: object }): Row => ({
  ...row,
  ...patch,
  details: { ...row.details, ...patch.details },
});

const changedColumns = <Row extends { details: object }>(before: Row, after: Row): Record<string, unknown> => {
  const details = JSON.stringify(after.details);
  return {
    ...Object.fromEntries(
      Object.entries(after).filter(([column, value]) => column !== "details" && value !== Reflect.get(before, column)),
    ),
    ...(details === JSON.stringify(before.details) ? {} : { details }),
  };
};

export const liveName = (session: SessionRecord | null): string | undefined =>
  session === null || session.state === "Archived" ? undefined : session.details.name;

export const bootOf = ({ boot }: { boot: string }): Boot => BootSchema.parse(JSON.parse(boot));

export const toBoot = (boot: Boot): string => JSON.stringify(boot);

export const toNextBox = (nextBox: z.infer<typeof NextBoxSchema>): string => JSON.stringify(nextBox);

export const nextBoxMemoryMib = ({ nextBox, boxMemoryMib }: SessionRecord): number =>
  NextBoxSchema.parse(JSON.parse(nextBox)).memoryMib ?? boxMemoryMib;

export const toBoxMemory = (boxMemory: z.infer<typeof BoxMemorySchema>): string => JSON.stringify(boxMemory);

export const reservedMibOf = ({ boxMemory }: TurnRecord): number | undefined =>
  BoxMemorySchema.parse(JSON.parse(boxMemory)).reservedMib;

export const toWork = (work: z.infer<typeof WorkSchema>): string => JSON.stringify(work);

export const workOf = (work: string): z.infer<typeof WorkSchema> => WorkSchema.parse(JSON.parse(work));

export const toCancelledBy = (caller: RequestCaller | undefined): string => JSON.stringify({ caller });

export const cancelledByOf = (cancelledBy: string): RequestCaller | undefined =>
  CancelledBySchema.parse(JSON.parse(cancelledBy)).caller;

export const toDeliveredEvents = (events: DeliveredEvent[]): string => JSON.stringify(events);

export const deliveredEventsOf = (deliveredEvents: string): DeliveredEvent[] =>
  DeliveredEventsSchema.parse(JSON.parse(deliveredEvents));

const bootedBy = (turn: TurnRecord): SessionPatch => {
  const { disk, checkoutDigest } = bootOf(turn);
  const { offeredBoot } = turn.details;
  return {
    ...(disk === undefined ? {} : { boot: toBoot({ disk, boxId: turn.boxId }) }),
    ...(offeredBoot === undefined
      ? {}
      : {
          details: {
            prebuildBoot: offeredBoot.kind === "Layer" ? offeredBoot.layer : undefined,
            prebuildAbsence:
              offeredBoot.kind === "Plain"
                ? { reason: offeredBoot.reason, detail: offeredBoot.detail, createdAt: turn.updatedAt }
                : undefined,
            checkoutDigest,
          },
        }),
  };
};

export const withBoot = (session: SessionRecord, running: TurnRecord | null): SessionRecord =>
  running === null ? session : patched(session, bootedBy(running));

export const isHead = (turn: TurnRecord): boolean => turn.details.foldedInto === undefined;

const phaseOf = ({ state, phase, details }: TurnRecord): TurnRecord["phase"] => {
  if (state === "Offered") return phase === "Offered" ? "Offered" : "Waiting";
  if (state === "Running") return details.snapshotRequests.length > 0 ? "Snapshotting" : "Working";
  return "Ended";
};

type EventPage = typeof eventPages.$inferSelect;

const isFull = ({ firstEventId, lastEventId, events }: EventPage, entry: string): boolean =>
  lastEventId - firstEventId + 1 >= EVENTS_PER_PAGE || events.length + entry.length > EVENT_PAGE_BYTES;

const turnsBack = (db: DurableDb<typeof tenantSchema>, sessionId: string, from: string | undefined) =>
  db.$with("back", { turnId: turnRecords.turnId, lineCount: turnRecords.lineCount }).as(sql`
    SELECT turn_id, line_count, json_extract(details, '$.previousTurnId') AS earlier_turn_id
    FROM ${turnRecords} WHERE turn_id = ${from ?? null} AND session_id = ${sessionId}
    UNION ALL
    SELECT earlier.turn_id, earlier.line_count, json_extract(earlier.details, '$.previousTurnId')
    FROM back JOIN ${turnRecords} AS earlier ON earlier.turn_id = back.earlier_turn_id`);

const handoversBack = (
  db: DurableDb<typeof tenantSchema>,
  sessionId: string,
  { from, alone }: { from: string | undefined; alone: boolean },
) => {
  const columns = {
    turnId: sql<string>`turn_id`.as("turn_id"),
    boxId: sql<string>`box_id`.as("box_id"),
    details: sql<string>`details`.as("details"),
    createdAt: sql<number>`created_at`.as("created_at"),
    isTurn: sql<number>`is_turn`.as("is_turn"),
    credentialHandoverId: sql<string | null>`credential_handover_id`.as("credential_handover_id"),
  };
  return db.$with("back", columns).as(sql`
    SELECT turn_id, box_id, details, ${Number.MAX_SAFE_INTEGER} AS created_at, 1 AS is_turn, NULL AS credential_handover_id
    FROM ${turnRecords} WHERE turn_id = ${from ?? null} AND session_id = ${sessionId}
    UNION ALL
    SELECT earlier.turn_id, earlier.box_id, earlier.details,
      coalesce((SELECT min(json_extract(value, '$.createdAt')) FROM json_each(back.details, '$.handovers')), back.created_at), 1, NULL
    FROM back JOIN ${turnRecords} AS earlier ON earlier.turn_id = json_extract(back.details, '$.previousHandoverTurnId')
    WHERE back.is_turn AND NOT ${Number(alone)}
    UNION ALL
    SELECT back.turn_id, back.box_id, handover.value, json_extract(handover.value, '$.createdAt'), 0,
      json_extract(handover.value, '$.credentialHandoverId')
    FROM back JOIN json_each(back.details, '$.handovers') AS handover
    WHERE back.is_turn
    ORDER BY created_at DESC, is_turn DESC, credential_handover_id DESC`);
};

export type HandoverQuery = {
  from: string | undefined;
  alone: boolean;
  where: (handover: ReturnType<typeof handoversBack>) => SQL | undefined;
  orderBy: (handover: ReturnType<typeof handoversBack>) => SQL[];
  limit: number;
};

export type TurnQuery = {
  from: string | undefined;
  where?: (turn: typeof turnRecords) => SQL | undefined;
  orderBy?: (turn: typeof turnRecords) => SQL[];
  limit: number;
};

type Held<Row> = { stored: Row | null; current: Row | null };
type HeldSubscription = Held<SubscriptionRecord> & {
  table: typeof subscriptionRecords | typeof queuedStartSubscriptions;
};

class Unit {
  readonly sessions = new Map<string, Held<SessionRecord>>();
  readonly turns = new Map<string, Held<TurnRecord>>();
  readonly subscriptions = new Map<string, HeldSubscription>();
  readonly events: StoredEvent[] = [];
  readonly loosened = new Set<string>();
  lastEventId: number | null = null;
}

export class TenantRecords {
  private readonly storage: () => DurableStorage;
  private readonly settleRest: (sessionIds: string[]) => void;
  private readonly sessionStored: (before: SessionRecord | null, session: SessionRecord) => void;
  private unit: Unit | null = null;

  constructor(
    storage: () => DurableStorage,
    settleRest: (sessionIds: string[]) => void,
    sessionStored: (before: SessionRecord | null, session: SessionRecord) => void,
  ) {
    this.storage = storage;
    this.settleRest = settleRest;
    this.sessionStored = sessionStored;
  }

  private db() {
    return durableDb(this.storage(), tenantSchema);
  }

  transaction<Result>(run: () => Result): Result {
    if (this.unit !== null) return run();
    const unit = new Unit();
    this.unit = unit;
    try {
      return this.storage().transactionSync(() => {
        const result = run();
        if (unit.loosened.size > 0) this.settleRest([...unit.loosened]);
        this.write();
        return result;
      });
    } finally {
      this.unit = null;
    }
  }

  mayRest(sessionId: string): void {
    this.transaction(() => this.held().loosened.add(sessionId));
  }

  write(): void {
    const { unit } = this;
    if (unit === null) return;
    for (const held of unit.sessions.values()) this.writeSession(held);
    for (const held of unit.turns.values()) this.writeTurn(held);
    for (const held of unit.subscriptions.values()) this.writeSubscription(held);
    this.writeEvents(unit);
  }

  private writeSession(held: Held<SessionRecord>): void {
    const { stored, current } = held;
    if (current === null || stored === current) return;
    const db = this.db();
    const { sessionId } = current;
    if (stored === null) {
      db.insert(sessionRecords)
        .values({ ...current, details: JSON.stringify(current.details) })
        .run();
    } else {
      const changed = changedColumns(stored, current);
      if (Object.keys(changed).length > 0)
        db.update(sessionRecords).set(changed).where(eq(sessionRecords.sessionId, sessionId)).run();
    }
    held.stored = current;
    this.sessionStored(stored, current);
    const before = liveName(stored);
    const name = liveName(current);
    if (before !== name) {
      if (before !== undefined) db.delete(sessionRecordNames).where(eq(sessionRecordNames.name, before)).run();
      if (name !== undefined) db.insert(sessionRecordNames).values({ name, sessionId }).run();
    }
    const tags = stored?.details.tags ?? [];
    for (const tag of tags.filter((each) => !current.details.tags.includes(each)))
      db.delete(sessionRecordTags)
        .where(and(eq(sessionRecordTags.tag, tag), eq(sessionRecordTags.sessionId, sessionId)))
        .run();
    for (const tag of current.details.tags.filter((each) => !tags.includes(each)))
      db.insert(sessionRecordTags).values({ tag, sessionId }).run();
  }

  private writeTurn(held: Held<TurnRecord>): void {
    const { stored, current } = held;
    if (current === null || stored === current) return;
    const db = this.db();
    if (stored === null) {
      db.insert(turnRecords)
        .values({ ...current, details: JSON.stringify(current.details) })
        .run();
    } else {
      const changed = changedColumns(stored, current);
      if (Object.keys(changed).length > 0)
        db.update(turnRecords).set(changed).where(eq(turnRecords.turnId, current.turnId)).run();
    }
    held.stored = current;
  }

  private writeSubscription(held: HeldSubscription): void {
    const { stored, current, table } = held;
    if (current === null || stored === current) return;
    const db = this.db();
    const { subscriptionId } = current;
    if (stored === null) {
      db.insert(table)
        .values({ ...current, details: JSON.stringify(current.details) })
        .run();
      for (const tag of table === subscriptionRecords ? current.details.crewTags : [])
        db.insert(subscriptionRecordTags).values({ tag, subscriptionId }).run();
    } else {
      const changed = changedColumns(stored, current);
      if (Object.keys(changed).length > 0)
        db.update(table).set(changed).where(eq(table.subscriptionId, subscriptionId)).run();
    }
    held.stored = current;
  }

  private writeEvents(unit: Unit): void {
    const events = unit.events.splice(0);
    const last = events.at(-1);
    if (last === undefined) return;
    const db = this.db();
    let page = this.newestPage();
    const pages = new Map<number, EventPage>();
    for (const event of events) {
      const entry = JSON.stringify(event);
      const { eventId, createdAt } = event;
      if (page === undefined || isFull(page, entry))
        page = { firstEventId: eventId, lastEventId: eventId, createdAt, events: "[]" };
      const joined = page.events === "[]" ? `[${entry}]` : `${page.events.slice(0, -1)},${entry}]`;
      page = { ...page, lastEventId: eventId, createdAt, events: joined };
      pages.set(page.firstEventId, page);
    }
    for (const { firstEventId, ...grown } of pages.values())
      db.insert(eventPages)
        .values({ firstEventId, ...grown })
        .onConflictDoUpdate({ target: eventPages.firstEventId, set: grown })
        .run();
    db.delete(eventPages)
      .where(
        and(lt(eventPages.createdAt, last.createdAt - EVENT_RETENTION_MS), lt(eventPages.lastEventId, last.eventId)),
      )
      .run();
  }

  private newestPage(): EventPage | undefined {
    return this.db().select().from(eventPages).orderBy(desc(eventPages.firstEventId)).limit(1).get();
  }

  lastEventId(): number {
    if (this.unit !== null && this.unit.lastEventId !== null) return this.unit.lastEventId;
    return (
      this.db()
        .select({ lastEventId: eventPages.lastEventId })
        .from(eventPages)
        .orderBy(desc(eventPages.firstEventId))
        .limit(1)
        .get()?.lastEventId ?? 0
    );
  }

  oldestEventId(): number | undefined {
    return this.eventPage(0, {}, 1)[0]?.eventId ?? this.unit?.events[0]?.eventId;
  }

  eventPage(afterEventId: number, { names = [], sessionId, triggerId }: EventFilter, limit: number): StoredEvent[] {
    const entry = (path: string): SQL => sql`json_extract(entry.value, ${path})`;
    return this.db()
      .select({ event: sql<string>`entry.value` })
      .from(eventPages)
      .innerJoin(sql`json_each(${eventPages.events}) AS entry`, sql`true`)
      .where(
        and(
          gt(eventPages.lastEventId, afterEventId),
          gt(entry("$.eventId"), afterEventId),
          gte(entry("$.createdAt"), this.eventsKeptSince()),
          names.length === 0 ? undefined : inJsonList(entry("$.payload.event"), names),
          sessionId === undefined
            ? undefined
            : or(eq(entry("$.sessionId"), sessionId), eq(entry("$.payload.sessionId"), sessionId)),
          triggerId === undefined ? undefined : eq(entry("$.payload.triggerId"), triggerId),
        ),
      )
      .orderBy(asc(eventPages.firstEventId), sql`entry.key`)
      .limit(limit)
      .all()
      .map(({ event }) => StoredEventSchema.parse(JSON.parse(event)));
  }

  private eventsKeptSince(): number {
    const newest =
      this.unit?.events.at(-1) ??
      this.db()
        .select({ createdAt: eventPages.createdAt })
        .from(eventPages)
        .orderBy(desc(eventPages.firstEventId))
        .limit(1)
        .get();
    return (newest?.createdAt ?? 0) - EVENT_RETENTION_MS;
  }

  *eventsAfter(eventId: number, names: readonly string[]): Generator<StoredEvent> {
    for (let after = eventId; ; ) {
      const page = this.eventPage(after, { names }, EVENTS_PER_PAGE);
      yield* page;
      const last = page.at(-1);
      if (last === undefined || page.length < EVENTS_PER_PAGE) break;
      after = last.eventId;
    }
    yield* this.unwritten(eventId);
  }

  private unwritten(eventId: number): StoredEvent[] {
    return (this.unit?.events ?? []).filter((event) => event.eventId > eventId);
  }

  hasEventAfter(eventId: number, names: readonly string[], matches: (event: StoredEvent) => boolean): boolean {
    if (this.unwritten(eventId).some(matches)) return true;
    for (const event of this.eventsAfter(eventId, names)) if (matches(event)) return true;
    return false;
  }

  addressEvent(eventId: number, sessionId: string): void {
    const event = this.held().events.find((each) => each.eventId === eventId);
    if (event === undefined) throw new Error(`event ${eventId} was written before it was addressed to ${sessionId}`);
    event.sessionId = sessionId;
  }

  appendEvent(event: Omit<StoredEvent, "eventId">): number {
    return this.transaction(() => {
      const unit = this.held();
      const eventId = this.lastEventId() + 1;
      unit.lastEventId = eventId;
      unit.events.push({ eventId, ...event });
      return eventId;
    });
  }

  private held(): Unit {
    if (this.unit === null) throw new Error("a record changes outside a transaction");
    return this.unit;
  }

  private heldSession(sessionId: string): Held<SessionRecord> {
    const held = this.unit?.sessions.get(sessionId);
    if (held !== undefined) return held;
    const row = this.db().select().from(sessionRecords).where(eq(sessionRecords.sessionId, sessionId)).get();
    return this.holdSession(sessionId, row === undefined ? null : toSessionRecord(row));
  }

  private holdSession(sessionId: string, stored: SessionRecord | null): Held<SessionRecord> {
    const held = this.unit?.sessions.get(sessionId) ?? { stored, current: stored };
    this.unit?.sessions.set(sessionId, held);
    return held;
  }

  private heldTurn(turnId: string): Held<TurnRecord> {
    const held = this.unit?.turns.get(turnId);
    if (held !== undefined) return held;
    const row = this.db().select().from(turnRecords).where(eq(turnRecords.turnId, turnId)).get();
    return this.holdTurn(turnId, row === undefined ? null : toTurnRecord(row));
  }

  private holdTurn(turnId: string, stored: TurnRecord | null): Held<TurnRecord> {
    const held = this.unit?.turns.get(turnId) ?? { stored, current: stored };
    this.unit?.turns.set(turnId, held);
    return held;
  }

  session(sessionId: string): SessionRecord | null {
    return this.heldSession(sessionId).current;
  }

  presentSession(sessionId: string): SessionRecord {
    const session = this.session(sessionId);
    if (session === null) throw new Error(`session ${sessionId} has no row`);
    return session;
  }

  turn(turnId: string): TurnRecord | null {
    return this.heldTurn(turnId).current;
  }

  presentTurn(turnId: string): TurnRecord {
    const turn = this.turn(turnId);
    if (turn === null) throw new Error(`turn ${turnId} has no row`);
    return turn;
  }

  sessions(sessionIds: readonly string[]): SessionRecord[] {
    return this.db()
      .select()
      .from(sessionRecords)
      .where(inJsonList(sessionRecords.sessionId, sessionIds))
      .all()
      .flatMap((row) => this.holdSession(row.sessionId, toSessionRecord(row)).current ?? []);
  }

  sessionNamed(name: string): SessionRecord | null {
    const named = this.db()
      .select({ sessionId: sessionRecordNames.sessionId })
      .from(sessionRecordNames)
      .where(eq(sessionRecordNames.name, name))
      .get();
    return named === undefined ? null : this.session(named.sessionId);
  }

  onBranch(repository: string, branch: string): SessionRecord[] {
    return this.found(
      and(
        eq(sessionRecords.repository, repository),
        eq(sql`json_extract(${sessionRecords.details}, '$.issue.branch')`, branch),
      ),
    );
  }

  startedBy({ triggerId, deliveryId }: TriggerFiring): string | null {
    const [started] = this.found(
      and(
        eq(sql`json_extract(${sessionRecords.details}, '$.trigger.triggerId')`, triggerId),
        eq(sql`json_extract(${sessionRecords.details}, '$.trigger.deliveryId')`, deliveryId),
      ),
    );
    return started?.sessionId ?? null;
  }

  withSnapshot(snapshotId: string): SessionRecord | null {
    const [session] = this.found(
      sql`${snapshotId} IN (
        SELECT json_extract(value, '$.snapshotId') FROM json_each(${sessionRecords.details}, '$.snapshots')
        UNION ALL
        SELECT json_extract(value, '$.snapshotId') FROM json_each(${sessionRecords.details}, '$.snapshotFailures')
      )`,
    );
    return session ?? null;
  }

  holdsSnapshotUnder(path: string): boolean {
    const held = sql`EXISTS (
      SELECT 1 FROM json_each(${sessionRecords.details}, '$.snapshots')
      WHERE instr(json_extract(value, '$.storageKey'), ${path}) > 0 AND json_extract(value, '$.replaced') IS NOT 1
    )`;
    return this.found(held, undefined, 1).length > 0;
  }

  found(
    where: SQL | undefined,
    orderBy: SQL[] = [asc(sessionRecords.createdAt), asc(sessionRecords.sessionId)],
    limit = NO_LIMIT,
  ): SessionRecord[] {
    return this.db()
      .select()
      .from(sessionRecords)
      .where(where)
      .orderBy(...orderBy)
      .limit(limit)
      .all()
      .map(toSessionRecord);
  }

  fired({ triggerId, deliveryId }: TriggerFiring): boolean {
    const key = and(eq(triggerFirings.triggerId, triggerId), eq(triggerFirings.deliveryId, deliveryId));
    return this.db().select().from(triggerFirings).where(key).get() !== undefined;
  }

  fire({ triggerId, deliveryId }: TriggerFiring, now: number): boolean {
    const db = this.db();
    const held = db
      .select({ source: triggers.source })
      .from(triggers)
      .where(eq(triggers.triggerId, triggerId))
      .unionAll(
        db
          .select({ source: sql<string>`'Schedule'` })
          .from(wakeSchedules)
          .where(eq(wakeSchedules.triggerId, triggerId)),
      )
      .get();
    if (held === undefined) return false;
    db.insert(triggerFirings).values({ triggerId, deliveryId }).run();
    if (held.source !== "Schedule") this.ran(triggerEventLastRuns, triggerId, now);
    return true;
  }

  ran(lastRuns: typeof triggerEventLastRuns | typeof wakeTriggerLastRuns, triggerId: string, firedAt: number): void {
    this.db()
      .insert(lastRuns)
      .values({ triggerId, firedAt })
      .onConflictDoUpdate({ target: lastRuns.triggerId, set: { firedAt } })
      .run();
  }

  openSessions(hostId?: string): SessionRecord[] {
    const stored = this.db()
      .select()
      .from(sessionRecords)
      .where(
        and(sql`${sessionRecords.isOpen} = 1`, hostId === undefined ? undefined : eq(sessionRecords.hostId, hostId)),
      )
      .orderBy(sessionRecords.hostId, sessionRecords.sessionId)
      .all()
      .map((row) => this.holdSession(row.sessionId, toSessionRecord(row)));
    const held = new Set([...stored, ...(this.unit?.sessions.values() ?? [])]);
    return [...held].flatMap(({ current }) =>
      current !== null && current.isOpen === 1 && (hostId === undefined || current.hostId === hostId) ? [current] : [],
    );
  }

  turns(turnIds: readonly string[]): TurnRecord[] {
    return turnIds.map((turnId) => this.presentTurn(turnId));
  }

  handedVariables(hostId: string, turnIds: readonly string[]) {
    const handover = sql`json_each(${turnRecords.details}, '$.handovers')`;
    return this.db()
      .select({
        turnId: turnRecords.turnId,
        latest: sql`max(json_each.key)`,
        variableNames: sql<string>`json_extract(json_each.value, '$.variableNames')`.mapWith((names): string[] =>
          HandoverSchema.shape.variableNames.parse(JSON.parse(names)),
        ),
      })
      .from(turnRecords)
      .innerJoin(handover, sql`json_extract(json_each.value, '$.hostId') = ${hostId}`)
      .where(inJsonList(turnRecords.turnId, turnIds))
      .groupBy(turnRecords.turnId)
      .all()
      .map(({ turnId, variableNames }) => ({ turnId, variableNames }));
  }

  openTurns(session: SessionRecord): TurnRecord[] {
    return this.turns(session.details.openTurnIds);
  }

  runningTurn(session: SessionRecord): TurnRecord | null {
    return this.openTurns(session).find(({ state }) => state === "Running") ?? null;
  }

  turnIn(sessionId: string, turnId: string): TurnRecord | null {
    const turn = this.turn(turnId);
    return turn?.sessionId === sessionId ? turn : null;
  }

  turnIds(sessionId: string): string[] {
    const db = this.db();
    const turns = turnsBack(db, sessionId, this.session(sessionId)?.details.newestTurnId);
    return db
      .with(turns)
      .select({ turnId: turns.turnId })
      .from(turns)
      .all()
      .map(({ turnId }) => turnId);
  }

  turnHistory(sessionId: string, { from, where, orderBy, limit }: TurnQuery): TurnRecord[] {
    const db = this.db();
    const turns = turnsBack(db, sessionId, from);
    return db
      .with(turns)
      .select(getTableColumns(turnRecords))
      .from(turns)
      .crossJoin(turnRecords)
      .where(and(eq(turnRecords.turnId, turns.turnId), where?.(turnRecords)))
      .orderBy(...(orderBy?.(turnRecords) ?? []))
      .limit(limit)
      .all()
      .map(toTurnRecord);
  }

  handoverHistory(sessionId: string, { from, alone, where, orderBy, limit }: HandoverQuery) {
    const db = this.db();
    const handovers = handoversBack(db, sessionId, { from, alone });
    return db
      .with(handovers)
      .select({ turnId: handovers.turnId, boxId: handovers.boxId, details: handovers.details })
      .from(handovers)
      .where(and(eq(handovers.isTurn, 0), where(handovers)))
      .orderBy(...orderBy(handovers))
      .limit(limit)
      .all()
      .map(({ details, ...turn }) => ({ ...turn, ...HandoverSchema.parse(JSON.parse(details)) }));
  }

  newestHandovers({ details }: SessionRecord, limit: number) {
    const found: ({ turnId: string; boxId: string } & TurnDetails["handovers"][number])[] = [];
    for (const { turnId, boxId, details: turn } of this.handoverTurns(details.newestTurnId)) {
      found.push(...turn.handovers.map((handover) => ({ turnId, boxId, ...handover })).toReversed());
      const lastOfPage = found[limit - 1];
      const oldest = found.at(-1);
      if (lastOfPage !== undefined && oldest !== undefined && lastOfPage.createdAt > oldest.createdAt) break;
    }
    return found;
  }

  linesBefore({ sessionId, details }: TurnRecord): number {
    const db = this.db();
    const turns = turnsBack(db, sessionId, details.previousTurnId);
    const lines = sql<number>`coalesce(sum(${turns.lineCount}), 0)`;
    return db.with(turns).select({ lines }).from(turns).get()?.lines ?? 0;
  }

  subscription(subscriptionId: string): SubscriptionRecord | null {
    return this.heldSubscription(subscriptionId)?.current ?? null;
  }

  private heldSubscription(subscriptionId: string): HeldSubscription | undefined {
    const held = this.unit?.subscriptions.get(subscriptionId);
    if (held !== undefined) return held;
    for (const table of [subscriptionRecords, queuedStartSubscriptions]) {
      const row = this.db().select().from(table).where(eq(table.subscriptionId, subscriptionId)).get();
      if (row !== undefined) return this.holdSubscription(row, table);
    }
    return undefined;
  }

  private holdSubscription(
    row: typeof subscriptionRecords.$inferSelect,
    table: HeldSubscription["table"],
  ): HeldSubscription {
    const stored = toSubscriptionRecord(row);
    const held = this.unit?.subscriptions.get(row.subscriptionId) ?? { stored, current: stored, table };
    this.unit?.subscriptions.set(row.subscriptionId, held);
    return held;
  }

  openSubscriptions(sessionId?: string): SubscriptionRecord[] {
    const stored = this.db()
      .select()
      .from(subscriptionRecords)
      .where(
        and(
          sql`${subscriptionRecords.state} != 'Ended'`,
          sessionId === undefined ? undefined : eq(subscriptionRecords.sessionId, sessionId),
        ),
      )
      .all()
      .map((row) => this.holdSubscription(row, subscriptionRecords));
    const held = new Set([...stored, ...(this.unit?.subscriptions.values() ?? [])]);
    return [...held]
      .flatMap(({ current, table }) =>
        current === null || current.state === "Ended" || table !== subscriptionRecords ? [] : [current],
      )
      .filter((subscription) => sessionId === undefined || subscription.sessionId === sessionId)
      .sort((a, b) => a.createdAt - b.createdAt || (a.subscriptionId < b.subscriptionId ? -1 : 1));
  }

  hasRoomWait(): boolean {
    const waits = sql`${subscriptionRecords.state} != 'Ended' AND json_extract(${subscriptionRecords.details}, '$.roomWait') IS NOT NULL`;
    const found = this.db()
      .select({ id: subscriptionRecords.subscriptionId })
      .from(subscriptionRecords)
      .where(waits)
      .get();
    return found !== undefined;
  }

  queuedSubscriptions(sessionId?: string): SubscriptionRecord[] {
    return this.db()
      .select()
      .from(queuedStartSubscriptions)
      .where(sessionId === undefined ? undefined : eq(queuedStartSubscriptions.sessionId, sessionId))
      .all()
      .flatMap((row) => this.holdSubscription(row, queuedStartSubscriptions).current ?? []);
  }

  insertSubscription(subscription: SubscriptionRecord): void {
    this.transaction(() => {
      const table = this.session(subscription.sessionId) === null ? queuedStartSubscriptions : subscriptionRecords;
      this.held().subscriptions.set(subscription.subscriptionId, { stored: null, current: subscription, table });
    });
  }

  updateSubscription(subscriptionId: string, patch: SubscriptionPatch): SubscriptionRecord {
    return this.transaction(() => {
      const held = this.heldSubscription(subscriptionId);
      if (held === undefined || held.current === null)
        throw new Error(`subscription ${subscriptionId} has no row to update`);
      held.current = patched(held.current, patch);
      return held.current;
    });
  }

  deleteSubscription(subscriptionId: string): void {
    this.transaction(() => {
      const held = this.heldSubscription(subscriptionId);
      if (held === undefined) return;
      this.db().delete(held.table).where(eq(held.table.subscriptionId, subscriptionId)).run();
      Object.assign(held, { stored: null, current: null });
    });
  }

  insertSession(session: NewSessionRecord): SessionRecord {
    return this.transaction(() => {
      const current: SessionRecord = {
        ...session,
        isOpen: 1,
        enteredAt: session.updatedAt,
        retainedDiskBytes: 0,
        boot: toBoot({}),
        lastTurnId: "",
        lastTurnState: "Open",
        lastTurnAt: session.createdAt,
      };
      this.held().sessions.set(session.sessionId, { stored: null, current });
      return current;
    });
  }

  updateSession(sessionId: string, patch: SessionPatch): SessionRecord {
    return this.transaction(() => {
      const held = this.heldSession(sessionId);
      if (held.current === null) throw new Error(`session ${sessionId} has no row to update`);
      const next = patched(held.current, patch);
      held.current = {
        ...next,
        isOpen: Number(next.state !== "Archived" || next.details.openTurnIds.length > 0),
        enteredAt: next.state === held.current.state ? next.enteredAt : (patch.updatedAt ?? Date.now()),
      };
      return held.current;
    });
  }

  deleteSession(sessionId: string): void {
    this.transaction(() => {
      if (this.session(sessionId) === null) return;
      this.write();
      const db = this.db();
      db.delete(sessionRecords).where(eq(sessionRecords.sessionId, sessionId)).run();
      const { sessions, turns, subscriptions } = this.held();
      sessions.set(sessionId, { stored: null, current: null });
      for (const [turnId, { current }] of turns)
        if (current?.sessionId === sessionId) turns.set(turnId, { stored: null, current: null });
      for (const held of subscriptions.values())
        if (held.current?.sessionId === sessionId) Object.assign(held, { stored: null, current: null });
    });
  }

  insertTurn(turn: NewTurnRecord): TurnRecord {
    return this.transaction(() => {
      const { newestTurnId, openTurnIds } = this.presentSession(turn.sessionId).details;
      const previousHandoverTurnId = this.newestHandoverTurn(newestTurnId);
      const current: TurnRecord = {
        ...turn,
        details: { ...turn.details, previousTurnId: newestTurnId, previousHandoverTurnId },
        isOpen: 1,
        state: "Offered",
        phase: "Waiting",
        phaseAt: turn.createdAt,
        unheldHeartbeats: 0,
        readyAt: 0,
        lineCount: 0,
        costBasis: "NotReported",
        costMicroUsd: 0,
        boot: toBoot({}),
        takesSteers: 0,
        boxMemory: toBoxMemory({}),
        deliveredEvents: toDeliveredEvents([]),
        work: toWork({}),
        cancelledBy: toCancelledBy(undefined),
        updatedAt: turn.createdAt,
      };
      this.held().turns.set(turn.turnId, { stored: null, current });
      this.updateSession(turn.sessionId, {
        lastTurnId: turn.turnId,
        lastTurnState: "Open",
        lastTurnAt: turn.createdAt,
        details: { newestTurnId: turn.turnId, openTurnIds: [...openTurnIds, turn.turnId] },
      });
      return current;
    });
  }

  newestHandoverTurn(from: string | undefined): string | undefined {
    for (const { turnId, isOpen, details } of this.handoverTurns(from))
      if (isOpen === 1 || details.handovers.length > 0) return turnId;
    return undefined;
  }

  updateTurn(turnId: string, patch: TurnPatch): TurnRecord {
    return this.transaction(() => {
      const held = this.heldTurn(turnId);
      const before = held.current;
      if (before === null) throw new Error(`turn ${turnId} has no row to update`);
      const stopsRunning = before.state === "Running" && patch.state !== undefined && patch.state !== "Running";
      if (stopsRunning) this.updateSession(before.sessionId, bootedBy(before));
      const settled = stopsRunning ? { boot: toBoot({}), details: { offeredBoot: undefined } } : {};
      const next = patched(patched(before, settled), patch);
      const phase = phaseOf(next);
      const { snapshotRequests, cancelRequested } = next.details;
      const current: TurnRecord = {
        ...next,
        phase,
        phaseAt: phase === before.phase ? next.phaseAt : (patch.phaseAt ?? Date.now()),
        isOpen: Number(phase !== "Ended" || snapshotRequests.length > 0 || cancelRequested),
      };
      held.current = current;
      this.followTurn(before, current);
      return current;
    });
  }

  private followTurn(before: TurnRecord, turn: TurnRecord): void {
    const session = this.presentSession(turn.sessionId);
    if (before.isOpen !== turn.isOpen) {
      const { openTurnIds } = session.details;
      this.updateSession(turn.sessionId, {
        details: {
          openTurnIds:
            turn.isOpen === 1
              ? this.inTurnOrder(session, [...openTurnIds, turn.turnId])
              : openTurnIds.filter((turnId) => turnId !== turn.turnId),
        },
      });
    }
    if (session.lastTurnId !== turn.turnId || inFlight(turn)) return;
    const last = turn.details.foldedInto === undefined ? turn : this.newestTurn(session, isHead);
    if (last === null) throw new Error(`every turn of session ${turn.sessionId} was folded into another`);
    this.updateSession(turn.sessionId, {
      lastTurnId: last.turnId,
      lastTurnState: inFlight(last) ? "Open" : last.state,
      lastTurnAt: last.updatedAt,
    });
  }

  private inTurnOrder(session: SessionRecord, turnIds: readonly string[]): string[] {
    const ordered: string[] = [];
    for (const { turnId } of this.newestFirst(session)) {
      if (turnIds.includes(turnId)) ordered.unshift(turnId);
      if (ordered.length === turnIds.length) break;
    }
    return ordered;
  }

  *newestFirst(session: SessionRecord, beforeTurnId?: string): Generator<TurnRecord> {
    let turnId =
      beforeTurnId === undefined ? session.details.newestTurnId : this.presentTurn(beforeTurnId).details.previousTurnId;
    while (turnId !== undefined) {
      const turn = this.presentTurn(turnId);
      yield turn;
      turnId = turn.details.previousTurnId;
    }
  }

  private *handoverTurns(from: string | undefined): Generator<TurnRecord> {
    for (let turnId = from; turnId !== undefined; ) {
      const turn = this.presentTurn(turnId);
      yield turn;
      turnId = turn.details.previousHandoverTurnId;
    }
  }

  newestTurn(session: SessionRecord, matches: (turn: TurnRecord) => boolean): TurnRecord | null {
    for (const turn of this.newestFirst(session)) if (matches(turn)) return turn;
    return null;
  }
}
