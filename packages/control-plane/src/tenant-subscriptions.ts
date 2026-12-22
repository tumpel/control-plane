import {
  type CompleteSubscriptionResultSchema,
  type CreateSubscriptionInputSchema,
  HostArchitectureSchema,
  type PauseSubscriptionResultSchema,
  type ResumeSubscriptionResultSchema,
  type SubscriptionFilterSchema,
  type SubscriptionPauseReasonSchema,
  SubscriptionSchema,
  SubscriptionSummarySchema,
} from "@tumpel/schemas";
import {
  and,
  eq,
  exists,
  getTableColumns,
  gt,
  inArray,
  lt,
  lte,
  max,
  ne,
  not,
  notExists,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { alias, unionAll } from "drizzle-orm/sqlite-core";
import type { z } from "zod";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { boundValue, inJsonList } from "./db/values.ts";
import { DELIVERY_BATCH, type DeliveryBatch, deliveryPrompt, subscriptionPrompt } from "./delivery-prompt.ts";
import type { HostRecord } from "./hosts";
import { newId } from "./id.ts";
import { keyset, orderedBy, PAGE_LIMIT, pageOf, searched, TIMESTAMP_ORDER } from "./paging.ts";
import type { ModelSource } from "./persona-model.ts";
import { carries, placeOn, pressureOn } from "./placement.ts";
import { epochMillis } from "./tenant-alarm.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import { endOfLog, type NewTenantEvent, oldestKept } from "./tenant-events.ts";
import {
  type FragmentPrompt,
  type Launch,
  type OfferedPrompt,
  type ReleaseCode,
  type Session,
  TenantSessions,
  type TurnRow,
  type TurnSettled,
} from "./tenant-sessions.ts";
import { capacityFailure, nonTransientPauseMessage, REPEATED_NON_TRANSIENT_FAILURE_LIMIT } from "./turn-failures.ts";

export type Subscription = z.infer<typeof SubscriptionSchema>;
type SubscriptionCreate = z.infer<typeof CreateSubscriptionInputSchema>["subscription"];
type SubscriptionFilter = z.infer<typeof SubscriptionFilterSchema>;
type PauseReason = z.infer<typeof SubscriptionPauseReasonSchema>;
type EndReason = Extract<Subscription, { state: "Ended" }>["reason"];
type Created = TenantResult<"createSubscription">["created"];
type Paused = z.infer<typeof PauseSubscriptionResultSchema>["paused"];
type Resumed = z.infer<typeof ResumeSubscriptionResultSchema>["resumed"];
type Completed = z.infer<typeof CompleteSubscriptionResultSchema>["completed"];

const DELIVERY_FAILURE_LIMIT = 3;
const START_REFUSAL_LIMIT = 10;
type SavedBatch = { kind: "Saved"; prompt: string; lastEventId: number; failedTurnId: string | null };
type SubscriptionDb = DurableDb<typeof tenantSchema>;

const {
  crews,
  events,
  eventSessions,
  sessions,
  sessionTags,
  subscriptions,
  subscriptionActives,
  subscriptionEnds,
  subscriptionCreditExhaustedPauses,
  subscriptionCrewFailingPauses,
  subscriptionCrewTags,
  subscriptionDeliveryFailedPauses,
  subscriptionEvents,
  subscriptionIdleSignals,
  subscriptionIdleWakeTurns,
  subscriptionRequestedPauses,
  subscriptionRoomSignals,
  subscriptionRoomWaitHosts,
  subscriptionRoomWaitSizes,
  subscriptionRoomWaits,
  subscriptionSessionFailures,
  subscriptionStartsRefusedPauses,
  subscriptionTurns,
  triggers,
  triggerScheduleDues,
  triggerSchedulePauses,
  triggerSessionTargets,
  turnFailures,
  turnFolds,
  turnResends,
  turns,
} = tenantSchema;

const stateTables = [
  subscriptionActives,
  subscriptionRequestedPauses,
  subscriptionDeliveryFailedPauses,
  subscriptionCreditExhaustedPauses,
  subscriptionCrewFailingPauses,
  subscriptionStartsRefusedPauses,
];

const subscriptionStates = (db: SubscriptionDb) => {
  const paused = db.$with("paused").as(
    unionAll(
      db
        .select({
          subscriptionId: subscriptionRequestedPauses.subscriptionId,
          state: sql<Subscription["state"]>`'Paused'`.as("state"),
          variant: sql<string>`json_object('state', 'Paused', 'reason',
        json_object('kind', 'ByRequest', 'message', ${subscriptionRequestedPauses.message}),
        'pausedAt', ${subscriptionRequestedPauses.pausedAt})`.as("variant"),
        })
        .from(subscriptionRequestedPauses),
      db
        .select({
          subscriptionId: subscriptionDeliveryFailedPauses.subscriptionId,
          state: sql<Subscription["state"]>`'Paused'`.as("state"),
          variant: sql<string>`json_object('state', 'Paused', 'reason',
        json_object('kind', 'DeliveryFailed', 'turnId', ${subscriptionDeliveryFailedPauses.turnId}),
        'pausedAt', ${subscriptionDeliveryFailedPauses.pausedAt})`.as("variant"),
        })
        .from(subscriptionDeliveryFailedPauses),
      db
        .select({
          subscriptionId: subscriptionCreditExhaustedPauses.subscriptionId,
          state: sql<Subscription["state"]>`'Paused'`.as("state"),
          variant: sql<string>`json_object('state', 'Paused', 'reason',
        json_object('kind', 'CreditExhausted', 'turnId', ${subscriptionCreditExhaustedPauses.turnId}),
        'pausedAt', ${subscriptionCreditExhaustedPauses.pausedAt})`.as("variant"),
        })
        .from(subscriptionCreditExhaustedPauses),
      db
        .select({
          subscriptionId: subscriptionCrewFailingPauses.subscriptionId,
          state: sql<Subscription["state"]>`'Paused'`.as("state"),
          variant: sql<string>`json_object('state', 'Paused', 'reason', json_object('kind', 'CrewFailing'),
        'pausedAt', ${subscriptionCrewFailingPauses.pausedAt})`.as("variant"),
        })
        .from(subscriptionCrewFailingPauses),
      db
        .select({
          subscriptionId: subscriptionStartsRefusedPauses.subscriptionId,
          state: sql<Subscription["state"]>`'Paused'`.as("state"),
          variant: sql<string>`json_object('state', 'Paused', 'reason', json_object('kind', 'StartsRefused'),
        'pausedAt', ${subscriptionStartsRefusedPauses.pausedAt})`.as("variant"),
        })
        .from(subscriptionStartsRefusedPauses),
    ),
  );
  const states = db.$with("states").as(
    unionAll(
      db
        .select({
          subscriptionId: subscriptionActives.subscriptionId,
          state: sql<Subscription["state"]>`'Active'`.as("state"),
          variant: sql<string>`json_object('state', 'Active')`.as("variant"),
        })
        .from(subscriptionActives),
      db.select({ subscriptionId: paused.subscriptionId, state: paused.state, variant: paused.variant }).from(paused),
      db
        .select({
          subscriptionId: subscriptionEnds.subscriptionId,
          state: sql<Subscription["state"]>`'Ended'`.as("state"),
          variant: sql<string>`json_object('state', 'Ended', 'reason', ${subscriptionEnds.reason},
        'endedAt', ${subscriptionEnds.endedAt})`.as("variant"),
        })
        .from(subscriptionEnds),
    ),
  );
  return { paused, states };
};

const selectSubscriptions = (
  db: SubscriptionDb,
  filter: Partial<SubscriptionFilter> & { subscriptionId?: string; open?: boolean },
  listing: SQL | undefined = undefined,
) => {
  const { paused, states } = subscriptionStates(db);
  const eventList = db
    .select({ value: subscriptionEvents.event })
    .from(subscriptionEvents)
    .where(eq(subscriptionEvents.subscriptionId, subscriptions.subscriptionId))
    .orderBy(subscriptionEvents.event)
    .as("subscription_event_list");
  const tagList = db
    .select({ value: subscriptionCrewTags.tag })
    .from(subscriptionCrewTags)
    .where(eq(subscriptionCrewTags.subscriptionId, subscriptions.subscriptionId))
    .orderBy(subscriptionCrewTags.tag)
    .as("subscription_tag_list");
  return db
    .with(paused, states)
    .select({
      ...getTableColumns(subscriptions),
      state: states.state,
      variant: states.variant,
      events: sql<string>`(${db.select({ list: sql`json_group_array(${eventList.value})` }).from(eventList)})`,
      crewTags: sql<string>`(${db.select({ list: sql`json_group_array(${tagList.value})` }).from(tagList)})`,
    })
    .from(subscriptions)
    .innerJoin(states, eq(states.subscriptionId, subscriptions.subscriptionId))
    .where(
      and(
        filter.subscriptionId === undefined ? undefined : eq(subscriptions.subscriptionId, filter.subscriptionId),
        filter.sessionId == null ? undefined : eq(subscriptions.sessionId, filter.sessionId),
        filter.state == null ? undefined : eq(states.state, filter.state),
        filter.crewId === undefined ? undefined : eq(subscriptions.crewId, filter.crewId),
        filter.open ? ne(states.state, "Ended") : undefined,
        listing,
      ),
    );
};

type SubscriptionRow = ReturnType<ReturnType<typeof selectSubscriptions>["all"]>[number];

const toSubscription = (tenantId: string, row: SubscriptionRow): Subscription => {
  const { events, crewTags, crewId, spineItem, variant, startRefusalsInARow: _startRefusalsInARow, ...base } = row;
  return SubscriptionSchema.parse({
    ...base,
    tenantId,
    crewId: crewId ?? undefined,
    spineItem: spineItem ?? undefined,
    events: JSON.parse(events),
    crewTags: JSON.parse(crewTags),
    ...JSON.parse(variant),
  });
};

const present = sql`1`;
const subscriptionIsOpen = (db: SubscriptionDb): SQL =>
  notExists(
    db
      .select({ present })
      .from(subscriptionEnds)
      .where(eq(subscriptionEnds.subscriptionId, subscriptions.subscriptionId)),
  );

const activeSubscriptionFor = (db: SubscriptionDb, session: SQLWrapper | string): SQL => {
  const own = alias(subscriptions, "own");
  const active = alias(subscriptionActives, "own_active");
  return exists(
    db
      .select({ present })
      .from(own)
      .innerJoin(active, eq(active.subscriptionId, own.subscriptionId))
      .where(eq(own.sessionId, session)),
  );
};

export const liveTargets = (db: SubscriptionDb, where: SQL) =>
  db
    .select({ sessionId: triggerSessionTargets.sessionId })
    .from(triggerSessionTargets)
    .innerJoin(triggers, eq(triggers.triggerId, triggerSessionTargets.triggerId))
    .where(
      and(
        where,
        or(
          ne(triggers.source, "Schedule"),
          and(
            exists(
              db
                .select({ present })
                .from(triggerScheduleDues)
                .where(eq(triggerScheduleDues.triggerId, triggers.triggerId)),
            ),
            notExists(
              db
                .select({ present })
                .from(triggerSchedulePauses)
                .where(eq(triggerSchedulePauses.triggerId, triggers.triggerId)),
            ),
          ),
        ),
      ),
    );

const listedEvents = (db: SubscriptionDb, subscriptionId: string | typeof subscriptions.subscriptionId) =>
  db
    .select({ event: subscriptionEvents.event })
    .from(subscriptionEvents)
    .where(eq(subscriptionEvents.subscriptionId, subscriptionId));

const unsharedCrewTag = (
  db: SubscriptionDb,
  subscriptionId: string | typeof subscriptions.subscriptionId,
  available: SQL,
): SQL =>
  exists(
    db
      .select({ present })
      .from(subscriptionCrewTags)
      .where(and(eq(subscriptionCrewTags.subscriptionId, subscriptionId), not(available))),
  );

const eventName = sql<string>`json_extract(${events.payload}, '$.event')`;
const refusalCaller = sql<string>`json_extract(${events.payload}, '$.caller.sessionId')`;
const refusalTags = sql`${subscriptionCrewTags.tag} IN (SELECT value FROM json_each(${events.payload}, '$.crewTags'))`;

const refusalMatch = (
  db: SubscriptionDb,
  subscriptionId: string | typeof subscriptions.subscriptionId,
  session: SQLWrapper,
): SQL => sql`(${eq(refusalCaller, session)} OR (${not(activeSubscriptionFor(db, refusalCaller))}
  AND ${not(unsharedCrewTag(db, subscriptionId, refusalTags))}))`;

const turnPending = sql`${turns.state} IN ('Offered', 'Running')`;
const carrier = (db: SubscriptionDb): SQL =>
  sql`coalesce((${db
    .select({ headTurnId: turnFolds.headTurnId })
    .from(turnFolds)
    .where(eq(turnFolds.turnId, subscriptionTurns.turnId))}), ${subscriptionTurns.turnId})`;

const carriedBy = (
  db: SubscriptionDb,
  turnId: string,
  carriedTurnId: typeof subscriptionTurns.turnId | typeof subscriptionIdleWakeTurns.turnId,
): SQL =>
  sql`(${eq(carriedTurnId, turnId)} OR ${inArray(
    carriedTurnId,
    db.select({ turnId: turnFolds.turnId }).from(turnFolds).where(eq(turnFolds.headTurnId, turnId)),
  )})`;

const matchedEvents = (db: SubscriptionDb, subscriptionId: string, cursor: number) => {
  const session = sql<string>`(${db
    .select({ sessionId: subscriptions.sessionId })
    .from(subscriptions)
    .where(eq(subscriptions.subscriptionId, subscriptionId))})`;
  const crew = and(
    sql`${eventSessions.eventId} IS NOT NULL`,
    ne(eventSessions.sessionId, session),
    or(eq(eventName, "SessionArchived"), not(activeSubscriptionFor(db, eventSessions.sessionId))),
    not(
      unsharedCrewTag(
        db,
        subscriptionId,
        sql`${subscriptionCrewTags.tag} IN (SELECT value FROM json_each(${eventSessions.tags}))`,
      ),
    ),
  );
  const room = exists(
    db
      .select({ present })
      .from(subscriptionRoomSignals)
      .where(
        and(
          eq(subscriptionRoomSignals.subscriptionId, subscriptionId),
          eq(subscriptionRoomSignals.signalEventId, events.eventId),
        ),
      ),
  );
  const idle = exists(
    db
      .select({ present })
      .from(subscriptionIdleSignals)
      .where(
        and(
          eq(subscriptionIdleSignals.subscriptionId, subscriptionId),
          eq(subscriptionIdleSignals.signalEventId, events.eventId),
        ),
      ),
  );
  const match = sql`CASE ${eventName}
    WHEN 'StartRefused' THEN ${refusalMatch(db, subscriptionId, session)}
    WHEN 'CapacityAvailable' THEN ${room}
    WHEN 'SessionIdle' THEN ${or(idle, crew)}
    ELSE ${crew} END`;
  return db
    .select({ event_id: events.eventId, payload: events.payload, created_at: events.createdAt })
    .from(events)
    .leftJoin(eventSessions, eq(eventSessions.eventId, events.eventId))
    .where(
      and(
        gt(events.eventId, cursor),
        or(
          and(eq(eventName, "TriggerStartRefused"), eq(eventSessions.sessionId, session)),
          and(inArray(eventName, listedEvents(db, subscriptionId)), match),
        ),
      ),
    );
};

const iso = (epochMs: number): string => new Date(epochMs).toISOString();

export abstract class TenantSubscriptions extends TenantSessions {
  private due: Set<string> | null = null;
  private released = new Map<string, ReleaseCode>();
  private subscriptionAlarmDirty = false;

  protected takeSubscriptionAlarmDirty(): boolean {
    const dirty = this.subscriptionAlarmDirty;
    this.subscriptionAlarmDirty = false;
    return dirty;
  }

  protected getSubscription(tenantId: string, subscriptionId: string): Subscription | null {
    const row = this.subscriptionRow(subscriptionId);
    return row === null ? null : toSubscription(tenantId, row);
  }

  protected listSubscriptions({
    tenantId,
    filter,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
  }: TenantInput<"listSubscriptions">): TenantResult<"listSubscriptions"> {
    const field = orderedBy(order, TIMESTAMP_ORDER);
    const page = keyset(order, subscriptions[field], subscriptions.subscriptionId, after);
    const rows = selectSubscriptions(
      durableDb(this.ctx.storage, tenantSchema),
      filter,
      and(searched(search, subscriptions.prompt), page.where),
    )
      .orderBy(...page.orderBy)
      .limit(limit + 1)
      .all();
    const { items, nextCursor } = pageOf(
      rows,
      limit,
      order,
      (row) => ({ id: row.subscriptionId, key: row[field] }),
      (row) => {
        const { prompt: _prompt, ...summary } = toSubscription(tenantId, row);
        return SubscriptionSummarySchema.parse(summary);
      },
    );
    return { subscriptions: items, nextCursor };
  }

  protected createSubscription(tenantId: string, create: SubscriptionCreate, now: number): Created {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const session = db
      .select({ state: sessions.state })
      .from(sessions)
      .where(eq(sessions.sessionId, create.sessionId))
      .get();
    if (session === undefined) return { kind: "NotFound" };
    if (session.state === "Archived") return { kind: "Archived" };
    if (session.state === "Failed") return { kind: "Failed" };
    if (create.crewId !== undefined) {
      const crew = db.select({ present }).from(crews).where(eq(crews.crewId, create.crewId)).get();
      if (crew === undefined) return { kind: "CrewNotFound", crewId: create.crewId };
    }
    if (create.crewTags.length > 0) {
      const persona = this.sessionPersona(create.sessionId);
      if (persona === null) throw new Error(`session ${create.sessionId} has no persona`);
      if (!persona.tumpelMcp) {
        return { kind: "PersonaLacksTumpelMcp", personaId: persona.personaId, personaName: persona.name };
      }
    }
    const subscriptionId = newId();
    this.ctx.storage.transactionSync(() => {
      db.insert(subscriptions)
        .values({
          subscriptionId,
          sessionId: create.sessionId,
          prompt: create.prompt,
          goal: create.goal,
          crewId: create.crewId,
          spineItem: create.spineItem,
          expiresAt: create.expiresAt,
          cursorEventId: endOfLog(this.ctx.storage),
          createdAt: now,
          updatedAt: now,
        })
        .run();
      db.insert(subscriptionActives).values({ subscriptionId }).run();
      for (const event of new Set(create.events)) db.insert(subscriptionEvents).values({ subscriptionId, event }).run();
      for (const tag of new Set(create.crewTags)) db.insert(subscriptionCrewTags).values({ subscriptionId, tag }).run();
    });
    this.subscriptionAlarmDirty = true;
    return { kind: "Created", subscription: this.presentSubscription(tenantId, subscriptionId) };
  }

  protected pauseSubscription(tenantId: string, subscriptionId: string, message: string, now: number): Paused {
    const row = this.subscriptionRow(subscriptionId);
    if (row === null) return { kind: "NotFound" };
    if (row.state === "Ended") return { kind: "Ended", subscription: toSubscription(tenantId, row) };
    if (row.state === "Active") {
      this.ctx.storage.transactionSync(() => this.pause(row, { kind: "ByRequest", message }, now));
    }
    return { kind: "Changed", subscription: this.presentSubscription(tenantId, subscriptionId) };
  }

  protected resumeSubscription(tenantId: string, subscriptionId: string, now: number): Resumed {
    const row = this.subscriptionRow(subscriptionId);
    if (row === null) return { kind: "NotFound" };
    if (row.state === "Ended") return { kind: "Ended", subscription: toSubscription(tenantId, row) };
    const db = durableDb(this.ctx.storage, tenantSchema);
    if (row.state === "Paused") {
      if (JSON.parse(row.crewTags).length > 0) {
        const persona = this.sessionPersona(row.sessionId);
        if (persona === null) throw new Error(`subscription ${subscriptionId} has no session ${row.sessionId}`);
        if (!persona.tumpelMcp) {
          return { kind: "PersonaLacksTumpelMcp", personaId: persona.personaId, personaName: persona.name };
        }
      }
      const oldest = oldestKept(this.ctx.storage, endOfLog(this.ctx.storage));
      if (row.cursorEventId < oldest - 1) {
        return { kind: "CursorExpired", cursorEventId: row.cursorEventId, oldestEventId: oldest };
      }
      this.ctx.storage.transactionSync(() => {
        this.clearState(subscriptionId);
        db.delete(subscriptionSessionFailures)
          .where(eq(subscriptionSessionFailures.subscriptionId, subscriptionId))
          .run();
        db.insert(subscriptionActives).values({ subscriptionId }).run();
        db.update(subscriptions)
          .set({
            crewFailuresInARow: 0,
            deliveryFailuresInARow: 0,
            startRefusalsInARow: 0,
            updatedAt: now,
          })
          .where(eq(subscriptions.subscriptionId, subscriptionId))
          .run();
        this.deliverIfDue(subscriptionId, now);
      });
    }
    return { kind: "Changed", subscription: this.presentSubscription(tenantId, subscriptionId) };
  }

  protected completeSubscription(tenantId: string, subscriptionId: string, now: number): Completed {
    const row = this.subscriptionRow(subscriptionId);
    if (row === null) return { kind: "NotFound" };
    if (row.state === "Ended") return { kind: "Ended", subscription: toSubscription(tenantId, row) };
    this.ctx.storage.transactionSync(() => this.end(row, "GoalMet", now));
    return { kind: "Changed", subscription: this.presentSubscription(tenantId, subscriptionId) };
  }

  protected deleteSubscription(subscriptionId: string, now: number): boolean {
    const row = this.subscriptionRow(subscriptionId);
    if (row === null) return false;
    this.ctx.storage.transactionSync(() => {
      this.cancelDelivery(row, now);
      durableDb(this.ctx.storage, tenantSchema)
        .delete(subscriptions)
        .where(eq(subscriptions.subscriptionId, subscriptionId))
        .run();
      this.lastActiveGone(row, now);
    });
    this.subscriptionAlarmDirty = true;
    return true;
  }

  protected personaCrewSubscriptionIds(personaId: string): string[] {
    const db = durableDb(this.ctx.storage, tenantSchema);
    return db
      .select({ subscriptionId: subscriptions.subscriptionId })
      .from(subscriptions)
      .innerJoin(sessions, eq(sessions.sessionId, subscriptions.sessionId))
      .where(
        and(
          eq(sessions.personaId, personaId),
          subscriptionIsOpen(db),
          exists(
            db
              .select({ present })
              .from(subscriptionCrewTags)
              .where(eq(subscriptionCrewTags.subscriptionId, subscriptions.subscriptionId)),
          ),
        ),
      )
      .orderBy(subscriptions.createdAt, subscriptions.subscriptionId)
      .all()
      .map(({ subscriptionId }) => subscriptionId);
  }

  protected expireSubscriptions(now: number): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const due = db
      .select({ subscriptionId: subscriptions.subscriptionId })
      .from(subscriptions)
      .where(and(subscriptionIsOpen(db), lte(epochMillis(subscriptions.expiresAt), now)))
      .all();
    for (const { subscriptionId } of due) {
      const row = this.subscriptionRow(subscriptionId);
      if (row === null) throw new Error(`subscription ${subscriptionId} vanished while it expired`);
      this.ctx.storage.transactionSync(() => this.end(row, "Expired", now));
    }
  }

  protected crewTagsOf(sessionId: string): string[] {
    const db = durableDb(this.ctx.storage, tenantSchema);
    return db
      .selectDistinct({ tag: subscriptionCrewTags.tag })
      .from(subscriptionCrewTags)
      .innerJoin(subscriptions, eq(subscriptions.subscriptionId, subscriptionCrewTags.subscriptionId))
      .innerJoin(subscriptionActives, eq(subscriptionActives.subscriptionId, subscriptionCrewTags.subscriptionId))
      .where(eq(subscriptions.sessionId, sessionId))
      .orderBy(subscriptionCrewTags.tag)
      .all()
      .map(({ tag }) => tag);
  }

  protected subscribed(sessionId: string): boolean {
    const db = durableDb(this.ctx.storage, tenantSchema);
    return (
      db
        .select({ present })
        .from(subscriptions)
        .innerJoin(subscriptionActives, eq(subscriptionActives.subscriptionId, subscriptions.subscriptionId))
        .where(eq(subscriptions.sessionId, sessionId))
        .get() !== undefined
    );
  }

  protected awaitsTurn(sessionId: string): boolean {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const targeted = liveTargets(db, eq(triggerSessionTargets.sessionId, sessionId));
    return this.subscribed(sessionId) || targeted.get() !== undefined;
  }

  protected override startTags(startedBy: Session["startedBy"], tags: string[]): string[] {
    if (startedBy.kind !== "Turn") return [...new Set(tags)].sort();
    return [...new Set([...this.crewTagsOf(startedBy.sessionId), ...tags])].sort();
  }

  protected override tumpelMcp(sessionId: string): boolean {
    return super.tumpelMcp(sessionId) || this.subscribed(sessionId);
  }

  protected async offerDue(tenantId: string): Promise<void> {
    await this.releaseRooms(tenantId);
    const due = this.due;
    this.due = new Set();
    if (due === null || due.size > 0) await this.offerHeld(tenantId, due === null ? null : [...due]);
  }

  protected deliverTriggerRefusal(sessionId: string, eventId: number, now: number): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    db.insert(eventSessions).values({ eventId, sessionId }).run();
    const active = db
      .select({ subscriptionId: subscriptions.subscriptionId })
      .from(subscriptions)
      .innerJoin(subscriptionActives, eq(subscriptionActives.subscriptionId, subscriptions.subscriptionId))
      .where(eq(subscriptions.sessionId, sessionId))
      .all();
    for (const { subscriptionId } of active) this.deliverIfDue(subscriptionId, now);
  }

  protected override appendEvent(event: NewTenantEvent, now: number): number {
    const eventId = super.appendEvent(event, now);
    if (!("sessionId" in event)) return eventId;
    if (event.event === "SessionFailed") {
      for (const row of this.openSubscriptions(event.sessionId)) this.end(row, event.event, now);
    }
    this.matchCrew(event, now);
    if (event.event === "SessionIdle") this.matchOwnIdle(eventId, event, now);
    return eventId;
  }

  private matchOwnIdle(eventId: number, event: Extract<NewTenantEvent, { event: "SessionIdle" }>, now: number): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const crewTag = exists(
      db
        .select({ present })
        .from(sessionTags)
        .where(and(eq(sessionTags.sessionId, turns.sessionId), eq(sessionTags.tag, subscriptionCrewTags.tag))),
    );
    const waiting = db
      .select({ subscriptionId: subscriptions.subscriptionId })
      .from(subscriptions)
      .innerJoin(subscriptionActives, eq(subscriptionActives.subscriptionId, subscriptions.subscriptionId))
      .innerJoin(
        subscriptionEvents,
        and(
          eq(subscriptionEvents.subscriptionId, subscriptions.subscriptionId),
          eq(subscriptionEvents.event, "SessionIdle"),
        ),
      )
      .where(
        and(
          eq(subscriptions.sessionId, event.sessionId),
          notExists(
            db
              .select({ present })
              .from(turns)
              .where(and(eq(turns.sessionId, event.sessionId), turnPending)),
          ),
          notExists(
            db
              .select({ present })
              .from(turns)
              .where(
                and(
                  turnPending,
                  ne(turns.sessionId, event.sessionId),
                  not(unsharedCrewTag(db, subscriptions.subscriptionId, crewTag)),
                  not(activeSubscriptionFor(db, turns.sessionId)),
                ),
              ),
          ),
          notExists(liveTargets(db, eq(triggerSessionTargets.sessionId, event.sessionId))),
          notExists(
            db
              .select({ present })
              .from(subscriptionIdleWakeTurns)
              .where(
                and(
                  eq(subscriptionIdleWakeTurns.subscriptionId, subscriptions.subscriptionId),
                  carriedBy(db, event.turnId, subscriptionIdleWakeTurns.turnId),
                ),
              ),
          ),
          notExists(
            db
              .select({ present })
              .from(turns)
              .innerJoin(turnFailures, eq(turnFailures.turnId, turns.turnId))
              .innerJoin(subscriptionTurns, eq(subscriptionTurns.turnId, turns.turnId))
              .where(
                and(
                  eq(turns.turnId, event.turnId),
                  eq(turns.state, "Failed"),
                  eq(turnFailures.reason, "PlanLimitReached"),
                ),
              ),
          ),
          notExists(db.select({ present }).from(turnResends).where(eq(turnResends.sessionId, event.sessionId))),
        ),
      )
      .all();
    for (const { subscriptionId } of waiting) {
      db.insert(subscriptionIdleSignals)
        .values({ subscriptionId, signalEventId: eventId })
        .onConflictDoUpdate({ target: subscriptionIdleSignals.subscriptionId, set: { signalEventId: eventId } })
        .run();
      const wakeTurnId = this.deliverIfDue(subscriptionId, now);
      if (wakeTurnId !== null) {
        db.insert(subscriptionIdleWakeTurns)
          .values({ turnId: wakeTurnId, subscriptionId })
          .onConflictDoNothing({ target: subscriptionIdleWakeTurns.turnId })
          .run();
      }
    }
  }

  protected override releaseRoom(hostId: string, code: ReleaseCode): void {
    this.refusedTurns.delete(hostId);
    if (!this.released.has(hostId)) this.released.set(hostId, code);
  }

  protected async hostAdmissionRaised(tenantId: string, hostId: string): Promise<void> {
    this.releaseRoom(hostId, "PoolExhausted");
    await this.releaseRooms(tenantId);
    await this.roomAvailable(tenantId, hostId, true);
  }

  private async releaseRooms(tenantId: string): Promise<void> {
    const released = this.released;
    this.released = new Map();
    if (released.size === 0) return;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const sized = db
      .select({ sized: max(subscriptionRoomWaits.sized) })
      .from(subscriptionRoomWaits)
      .get()?.sized;
    if (sized === null || sized === undefined) return;
    const hosts = sized === 1 ? await this.hostRecords(tenantId) : [];
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const [hostId, code] of released) this.releaseHost(tenantId, hosts, hostId, code, now);
    });
  }

  private releaseHost(tenantId: string, hosts: HostRecord[], hostId: string, code: ReleaseCode, now: number): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const waits = db
      .select({
        subscriptionId: subscriptionRoomWaits.subscriptionId,
        sessionId: subscriptions.sessionId,
        sized: subscriptionRoomWaits.sized,
      })
      .from(subscriptionRoomWaits)
      .innerJoin(subscriptions, eq(subscriptions.subscriptionId, subscriptionRoomWaits.subscriptionId))
      .all();
    const fitting = new Set(waits.filter((wait) => wait.sized === 0).map((wait) => wait.subscriptionId));
    const host = hosts.find((each) => each.hostId === hostId);
    const sized = waits.some((wait) => wait.sized === 1);
    const heard = this.hostHeadroom(hostId);
    if (sized && heard !== undefined && !this.becamePresent(heard) && pressureOn(heard) === null) {
      const pinned = db
        .select({ subscriptionId: subscriptionRoomWaitHosts.subscriptionId })
        .from(subscriptionRoomWaitHosts)
        .where(eq(subscriptionRoomWaitHosts.hostId, hostId))
        .all();
      for (const { subscriptionId } of pinned) fitting.add(subscriptionId);
    }
    if (sized && host !== undefined && host.placement !== "Paused") {
      const sizes = db.select().from(subscriptionRoomWaitSizes).all();
      const usage = this.listHostUsage(tenantId).find((each) => each.hostId === hostId);
      const victims = this.heldBoxes().filter((box) => box.evictable && box.hostId === hostId);
      for (const wait of waits) {
        const fits = sizes.some(
          (size) =>
            size.subscriptionId === wait.subscriptionId &&
            carries(host, { architectures: [HostArchitectureSchema.parse(size.architecture)] }) &&
            "evict" in
              placeOn(
                usage,
                host,
                { boxMemoryMib: size.boxMemoryMib, boxDiskMib: size.boxDiskMib },
                victims.filter((box) => box.sessionId !== wait.sessionId),
              ),
        );
        if (fits) fitting.add(wait.subscriptionId);
      }
    }
    if (fitting.size === 0) return;
    const eventId = this.appendEvent({ event: "CapacityAvailable", hostId, code }, now);
    const ids = [...fitting];
    db.insert(subscriptionRoomSignals)
      .select(
        db
          .select({
            subscriptionId: sql<string>`value`.as("subscription_id"),
            signalEventId: boundValue("signal_event_id", eventId),
          })
          .from(sql`json_each(${JSON.stringify(ids)})`)
          .where(sql`true`),
      )
      .onConflictDoUpdate({ target: subscriptionRoomSignals.subscriptionId, set: { signalEventId: eventId } })
      .run();
    db.delete(subscriptionRoomWaits).where(inJsonList(subscriptionRoomWaits.subscriptionId, ids)).run();
    for (const subscriptionId of fitting) this.deliverIfDue(subscriptionId, now);
  }

  protected recordRefused(
    event: Extract<NewTenantEvent, { event: "StartRefused" }>,
    launch: Launch | null,
    now: number,
    take?: () => boolean,
  ): void {
    this.ctx.storage.transactionSync(() => {
      if (take !== undefined && !take()) return;
      this.routeRefusal(this.appendEvent(event, now), event, launch, now);
    });
  }

  private routeRefusal(
    eventId: number,
    { operation, refusal: { code } }: Extract<NewTenantEvent, { event: "StartRefused" }>,
    launch: Launch | null,
    now: number,
  ): void {
    const room =
      operation === "Send" &&
      (code === "PoolExhausted" || code === "NoHostAvailable" || code === "HostDegraded" || code === "HostOffline");
    if (room && launch === null) throw new Error(`a ${code} refusal reached routing without the launch it refused`);
    const db = durableDb(this.ctx.storage, tenantSchema);
    const active = exists(
      db
        .select({ present })
        .from(subscriptionActives)
        .where(eq(subscriptionActives.subscriptionId, subscriptions.subscriptionId)),
    );
    const listed = inArray(sql`'StartRefused'`, listedEvents(db, subscriptions.subscriptionId));
    const wait = room ? inArray(sql`'CapacityAvailable'`, listedEvents(db, subscriptions.subscriptionId)) : sql`0`;
    const recipients = db
      .select({
        subscriptionId: subscriptions.subscriptionId,
        active: active.mapWith(Boolean),
        listed: listed.mapWith(Boolean),
        wait: wait.mapWith(Boolean),
      })
      .from(subscriptions)
      .crossJoin(events)
      .where(
        and(
          eq(events.eventId, eventId),
          subscriptionIsOpen(db),
          refusalMatch(db, subscriptions.subscriptionId, subscriptions.sessionId),
          or(active, wait),
        ),
      )
      .orderBy(subscriptions.subscriptionId)
      .all();
    for (const { subscriptionId, active, listed, wait } of recipients) {
      if (wait && launch !== null) {
        db.insert(subscriptionRoomWaits)
          .values({ subscriptionId, sized: 1 })
          .onConflictDoNothing({ target: subscriptionRoomWaits.subscriptionId })
          .run();
        if ("hostId" in launch) {
          db.insert(subscriptionRoomWaitHosts)
            .values({ subscriptionId, hostId: launch.hostId })
            .onConflictDoNothing()
            .run();
        } else {
          db.insert(subscriptionRoomWaitSizes)
            .select(
              db
                .select({
                  subscriptionId: boundValue("subscription_id", subscriptionId),
                  architecture: sql<string>`value`.as("architecture"),
                  boxMemoryMib: boundValue("box_memory_mib", launch.box.boxMemoryMib),
                  boxDiskMib: boundValue("box_disk_mib", launch.box.boxDiskMib),
                })
                .from(sql`json_each(${JSON.stringify(launch.architectures)})`)
                .where(sql`true`),
            )
            .onConflictDoNothing()
            .run();
        }
      }
      if (active && !this.countStartRefusal(subscriptionId, now) && listed) this.deliverIfDue(subscriptionId, now);
    }
  }

  private acknowledgeDelivery(subscriptionId: string, lastEventId: number): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    db.update(subscriptions)
      .set({ cursorEventId: lastEventId })
      .where(and(eq(subscriptions.subscriptionId, subscriptionId), lt(subscriptions.cursorEventId, lastEventId)))
      .run();
    db.delete(subscriptionRoomSignals)
      .where(
        and(
          eq(subscriptionRoomSignals.subscriptionId, subscriptionId),
          lte(subscriptionRoomSignals.signalEventId, lastEventId),
        ),
      )
      .run();
    db.delete(subscriptionIdleSignals)
      .where(
        and(
          eq(subscriptionIdleSignals.subscriptionId, subscriptionId),
          lte(subscriptionIdleSignals.signalEventId, lastEventId),
        ),
      )
      .run();
  }

  protected override promptSource(turnId: string): string {
    const delivery = durableDb(this.ctx.storage, tenantSchema)
      .select({ subscriptionId: subscriptionTurns.subscriptionId })
      .from(subscriptionTurns)
      .where(eq(subscriptionTurns.turnId, turnId))
      .get();
    if (delivery === undefined) return super.promptSource(turnId);
    return `the events of subscription ${delivery.subscriptionId}`;
  }

  protected override resends(turnId: string): boolean {
    return (
      durableDb(this.ctx.storage, tenantSchema)
        .select({ present })
        .from(subscriptionTurns)
        .where(eq(subscriptionTurns.turnId, turnId))
        .get() === undefined
    );
  }

  protected override survivesArchive(turnId: string): boolean {
    const db = durableDb(this.ctx.storage, tenantSchema);
    return (
      db
        .select({ present })
        .from(subscriptionTurns)
        .where(eq(carrier(db), turnId))
        .get() !== undefined
    );
  }

  private delivery(turnId: string): { subscription: SubscriptionRow; composed: number; prompt: string } | null {
    const delivery = durableDb(this.ctx.storage, tenantSchema)
      .select({
        subscriptionId: subscriptionTurns.subscriptionId,
        composed: subscriptionTurns.composed,
        prompt: turns.prompt,
      })
      .from(subscriptionTurns)
      .innerJoin(turns, eq(turns.turnId, subscriptionTurns.turnId))
      .where(eq(subscriptionTurns.turnId, turnId))
      .get();
    if (delivery === undefined) return null;
    const subscription = this.subscriptionRow(delivery.subscriptionId);
    if (subscription === null) throw new Error(`delivery turn ${turnId} lost its subscription`);
    return { subscription, composed: delivery.composed, prompt: delivery.prompt };
  }

  protected override offeredPrompt(harness: string, turn: TurnRow): OfferedPrompt {
    const delivery = this.delivery(turn.turn_id);
    if (delivery === null) return super.offeredPrompt(harness, turn);
    if (delivery.composed === 1) return { kind: "Composed", prompt: delivery.prompt };
    const row = delivery.subscription;
    const batch = this.batch(row);
    if (batch.kind === "Malformed") {
      if (row.state === "Active") this.pause(row, { kind: "DeliveryFailed", turnId: turn.turn_id }, Date.now());
      return { kind: "Uncomposable", cause: batch.cause };
    }
    this.commitBatch(turn.turn_id, batch);
    return { kind: "Composed", prompt: batch.prompt };
  }

  protected override fragmentPrompt(turn: TurnRow): FragmentPrompt {
    const delivery = this.delivery(turn.turn_id);
    if (delivery === null) return super.fragmentPrompt(turn);
    if (delivery.composed === 1) return { kind: "Composed", prompt: delivery.prompt };
    const batch = this.batch(delivery.subscription);
    if (batch.kind === "Malformed") return { kind: "Uncomposable" };
    return { kind: "Composed", prompt: batch.prompt, commit: () => this.commitBatch(turn.turn_id, batch) };
  }

  private batch(row: SubscriptionRow): SavedBatch | { kind: "Malformed"; cause: string } {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const subscriptionId = row.subscriptionId;
    const tenantId = this.ctx.id.name;
    if (tenantId === undefined) throw new Error("the tenant Durable Object composes a delivery turn but has no name");
    const plan = subscriptionPrompt(row.prompt, row.goal);
    const carrierTurn = alias(turns, "carrier");
    const failed = db
      .select({
        turnId: subscriptionTurns.turnId,
        prompt: turns.prompt,
        lastEventId: subscriptionTurns.lastEventId,
      })
      .from(subscriptionTurns)
      .innerJoin(turns, eq(turns.turnId, subscriptionTurns.turnId))
      .innerJoin(carrierTurn, eq(carrierTurn.turnId, carrier(db)))
      .where(
        and(
          eq(subscriptionTurns.subscriptionId, subscriptionId),
          eq(subscriptionTurns.composed, 1),
          eq(carrierTurn.state, "Failed"),
        ),
      )
      .get();
    const batch: DeliveryBatch | null =
      failed === undefined
        ? deliveryPrompt(
            plan,
            tenantId,
            matchedEvents(db, subscriptionId, row.cursorEventId).orderBy(events.eventId).limit(DELIVERY_BATCH).all(),
          )
        : { kind: "Batch", prompt: failed.prompt, lastEventId: failed.lastEventId };
    if (batch?.kind === "Malformed") return batch;
    return {
      kind: "Saved",
      prompt: batch?.prompt ?? plan,
      lastEventId: batch?.lastEventId ?? row.cursorEventId,
      failedTurnId: failed?.turnId ?? null,
    };
  }

  private commitBatch(turnId: string, batch: SavedBatch): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    if (batch.failedTurnId !== null) {
      db.insert(subscriptionIdleWakeTurns)
        .select(
          db
            .select({ turnId: boundValue("turn_id", turnId), subscriptionId: subscriptionIdleWakeTurns.subscriptionId })
            .from(subscriptionIdleWakeTurns)
            .where(eq(subscriptionIdleWakeTurns.turnId, batch.failedTurnId)),
        )
        .onConflictDoNothing({ target: subscriptionIdleWakeTurns.turnId })
        .run();
      db.delete(subscriptionTurns).where(eq(subscriptionTurns.turnId, batch.failedTurnId)).run();
    }
    db.update(turns).set({ prompt: batch.prompt }).where(eq(turns.turnId, turnId)).run();
    db.update(subscriptionTurns)
      .set({ composed: 1, lastEventId: batch.lastEventId })
      .where(eq(subscriptionTurns.turnId, turnId))
      .run();
  }

  private subscriptionRow(subscriptionId: string): SubscriptionRow | null {
    return selectSubscriptions(durableDb(this.ctx.storage, tenantSchema), { subscriptionId }).get() ?? null;
  }

  private presentSubscription(tenantId: string, subscriptionId: string): Subscription {
    const subscription = this.getSubscription(tenantId, subscriptionId);
    if (subscription === null) throw new Error(`subscription ${subscriptionId} vanished while it was read back`);
    return subscription;
  }

  protected override retireSession(sessionId: string, by: "Stop" | "Archive"): void {
    super.retireSession(sessionId, by);
    if (by !== "Archive") return;
    const now = Date.now();
    for (const row of this.openSubscriptions(sessionId)) this.end(row, "SessionArchived", now);
  }

  private lastActiveGone(row: SubscriptionRow, now: number): void {
    if (row.state === "Active") this.restartStoppedTimer(row.sessionId, now);
  }

  private openSubscriptions(sessionId: string): SubscriptionRow[] {
    return selectSubscriptions(durableDb(this.ctx.storage, tenantSchema), { sessionId, open: true }).all();
  }

  private deliverIfDue(subscriptionId: string, now: number): string | null {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const saved = exists(
      db
        .select({ present })
        .from(subscriptionTurns)
        .where(
          and(eq(subscriptionTurns.subscriptionId, subscriptions.subscriptionId), eq(subscriptionTurns.composed, 1)),
        ),
    );
    const pending = exists(
      db
        .select({ present })
        .from(subscriptionTurns)
        .innerJoin(turns, eq(turns.turnId, carrier(db)))
        .where(and(eq(subscriptionTurns.subscriptionId, subscriptions.subscriptionId), turnPending)),
    );
    const row = db
      .select({
        sessionId: subscriptions.sessionId,
        session: {
          hostId: sessions.hostId,
          boxId: sessions.boxId,
          principalId: sessions.principalId,
          model: sessions.model,
          modelSource: sql<ModelSource>`${sessions.modelSource}`,
        },
        prompt: subscriptions.prompt,
        cursorEventId: subscriptions.cursorEventId,
        saved: saved.mapWith(Boolean),
      })
      .from(subscriptions)
      .innerJoin(subscriptionActives, eq(subscriptionActives.subscriptionId, subscriptions.subscriptionId))
      .leftJoin(sessions, eq(sessions.sessionId, subscriptions.sessionId))
      .where(and(eq(subscriptions.subscriptionId, subscriptionId), not(pending)))
      .get();
    if (row === undefined) return null;
    if (!row.saved && matchedEvents(db, subscriptionId, row.cursorEventId).limit(1).get() === undefined) return null;
    if (row.session === null) throw new Error(`subscription ${subscriptionId} lost its session while it queued a turn`);
    const turn = this.newTurn(
      {
        session_id: row.sessionId,
        principal_id: row.session.principalId,
        model: row.session.model,
        model_source: row.session.modelSource,
      },
      row.session.hostId,
      row.session.boxId,
      { prompt: row.prompt },
      now,
    );
    db.insert(subscriptionTurns).values({ turnId: turn.turn_id, subscriptionId }).run();
    this.due?.add(row.sessionId);
    return turn.turn_id;
  }

  private cancelDelivery(row: SubscriptionRow, now: number): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const waiting = db
      .select({ turnId: subscriptionTurns.turnId })
      .from(subscriptionTurns)
      .innerJoin(turns, eq(turns.turnId, subscriptionTurns.turnId))
      .where(
        and(
          eq(subscriptionTurns.subscriptionId, row.subscriptionId),
          eq(turns.state, "Offered"),
          eq(turns.offerSent, 0),
        ),
      )
      .all();
    for (const { turnId } of waiting) {
      db.delete(subscriptionTurns).where(eq(subscriptionTurns.turnId, turnId)).run();
      this.cancelWaiting(
        row.sessionId,
        turnId,
        "Cancelled",
        "the subscription that queued this turn was paused, completed, ended or deleted, so the turn never ran",
        now,
      );
    }
  }

  private pause(row: SubscriptionRow, reason: PauseReason, now: number): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const { subscriptionId, sessionId } = row;
    this.cancelDelivery(row, now);
    this.clearState(subscriptionId);
    db.delete(subscriptionSessionFailures).where(eq(subscriptionSessionFailures.subscriptionId, subscriptionId)).run();
    db.update(subscriptions).set({ updatedAt: now }).where(eq(subscriptions.subscriptionId, subscriptionId)).run();
    const pausedAt = iso(now);
    if (reason.kind === "ByRequest") {
      db.insert(subscriptionRequestedPauses).values({ subscriptionId, message: reason.message, pausedAt }).run();
    }
    if (reason.kind === "DeliveryFailed") {
      db.insert(subscriptionDeliveryFailedPauses).values({ subscriptionId, turnId: reason.turnId, pausedAt }).run();
    }
    if (reason.kind === "CreditExhausted") {
      db.insert(subscriptionCreditExhaustedPauses).values({ subscriptionId, turnId: reason.turnId, pausedAt }).run();
    }
    if (reason.kind === "StartsRefused") {
      db.insert(subscriptionStartsRefusedPauses).values({ subscriptionId, pausedAt }).run();
    }
    this.lastActiveGone(row, now);
    this.appendEvent({ event: "SubscriptionPaused", subscriptionId, sessionId, reason }, now);
  }

  private clearState(subscriptionId: string): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    for (const table of stateTables) db.delete(table).where(eq(table.subscriptionId, subscriptionId)).run();
  }

  private end(row: SubscriptionRow, reason: EndReason, now: number): void {
    this.subscriptionAlarmDirty = true;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const { subscriptionId, sessionId } = row;
    this.cancelDelivery(row, now);
    this.clearState(subscriptionId);
    db.delete(subscriptionSessionFailures).where(eq(subscriptionSessionFailures.subscriptionId, subscriptionId)).run();
    db.delete(subscriptionRoomWaits).where(eq(subscriptionRoomWaits.subscriptionId, subscriptionId)).run();
    db.delete(subscriptionRoomSignals).where(eq(subscriptionRoomSignals.subscriptionId, subscriptionId)).run();
    db.delete(subscriptionIdleSignals).where(eq(subscriptionIdleSignals.subscriptionId, subscriptionId)).run();
    db.delete(subscriptionIdleWakeTurns).where(eq(subscriptionIdleWakeTurns.subscriptionId, subscriptionId)).run();
    db.update(subscriptions).set({ updatedAt: now }).where(eq(subscriptions.subscriptionId, subscriptionId)).run();
    db.insert(subscriptionEnds)
      .values({ subscriptionId, reason, endedAt: iso(now) })
      .run();
    this.lastActiveGone(row, now);
    this.appendEvent({ event: "SubscriptionEnded", subscriptionId, sessionId, reason }, now);
  }

  protected override turnSettled(settled: TurnSettled, now: number): void {
    super.turnSettled(settled, now);
    const db = durableDb(this.ctx.storage, tenantSchema);
    const active = db
      .select({ subscriptionId: subscriptions.subscriptionId })
      .from(subscriptions)
      .innerJoin(subscriptionActives, eq(subscriptionActives.subscriptionId, subscriptions.subscriptionId))
      .where(eq(subscriptions.sessionId, settled.sessionId))
      .all();
    const subscriptionIds = active.map(({ subscriptionId }) => subscriptionId);
    if (settled.kind === "Failed" && settled.reason === "CreditExhausted") {
      for (const subscriptionId of subscriptionIds) this.pauseCreditExhausted(subscriptionId, settled.turnId, now);
    } else if (settled.kind === "Completed" || !settled.advancesStreak) {
      if (subscriptionIds.length > 0) {
        db.delete(subscriptionSessionFailures)
          .where(inJsonList(subscriptionSessionFailures.subscriptionId, subscriptionIds))
          .run();
      }
    } else {
      for (const subscriptionId of subscriptionIds) {
        const previous = db
          .select({
            reason: subscriptionSessionFailures.reason,
            failureCount: subscriptionSessionFailures.failureCount,
          })
          .from(subscriptionSessionFailures)
          .where(eq(subscriptionSessionFailures.subscriptionId, subscriptionId))
          .get();
        const failureCount = previous?.reason === settled.reason ? previous.failureCount + 1 : 1;
        if (failureCount >= REPEATED_NON_TRANSIENT_FAILURE_LIMIT) {
          db.delete(subscriptionSessionFailures)
            .where(eq(subscriptionSessionFailures.subscriptionId, subscriptionId))
            .run();
          const row = this.subscriptionRow(subscriptionId);
          if (row !== null && row.state === "Active") {
            this.pause(
              row,
              { kind: "ByRequest", message: nonTransientPauseMessage(settled.reason, settled.turnId, settled.detail) },
              now,
            );
          }
          continue;
        }
        db.insert(subscriptionSessionFailures)
          .values({ subscriptionId, reason: settled.reason, failureCount, updatedAt: now })
          .onConflictDoUpdate({
            target: subscriptionSessionFailures.subscriptionId,
            set: { reason: settled.reason, failureCount, updatedAt: now },
          })
          .run();
      }
    }
    this.deliveryEnded(settled, now);
  }

  private deliveryEnded(settled: TurnSettled, now: number): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const carried = db
      .select()
      .from(subscriptionTurns)
      .where(carriedBy(db, settled.turnId, subscriptionTurns.turnId))
      .orderBy(subscriptionTurns.turnId)
      .all();
    for (const delivery of carried) this.deliverySettled(settled, delivery, now);
  }

  private deliverySettled(settled: TurnSettled, delivery: typeof subscriptionTurns.$inferSelect, now: number): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const { subscriptionId } = delivery;
    if (settled.kind === "Completed") this.acknowledgeDelivery(subscriptionId, delivery.lastEventId);
    if (settled.kind === "Completed" || delivery.composed === 0) {
      db.delete(subscriptionTurns).where(eq(subscriptionTurns.turnId, delivery.turnId)).run();
    }
    if (
      settled.kind === "Failed" &&
      (settled.reason === "Cancelled" || settled.reason === "CreditExhausted" || capacityFailure(settled.reason))
    ) {
      return;
    }
    db.update(subscriptions)
      .set({
        deliveryFailuresInARow: settled.kind === "Failed" ? sql`${subscriptions.deliveryFailuresInARow} + 1` : 0,
        updatedAt: now,
      })
      .where(eq(subscriptions.subscriptionId, subscriptionId))
      .run();
    const row = this.subscriptionRow(subscriptionId);
    if (row === null || row.state !== "Active") return;
    if (row.deliveryFailuresInARow >= DELIVERY_FAILURE_LIMIT) {
      this.pause(row, { kind: "DeliveryFailed", turnId: settled.turnId }, now);
      return;
    }
    this.deliverIfDue(subscriptionId, now);
  }

  private matchCrew(event: NewTenantEvent & { sessionId: string }, now: number): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const active = exists(
      db
        .select({ present })
        .from(subscriptionActives)
        .where(eq(subscriptionActives.subscriptionId, subscriptions.subscriptionId)),
    );
    const listed = inArray(sql`${event.event}`, listedEvents(db, subscriptions.subscriptionId));
    const tag = exists(
      db
        .select({ present })
        .from(sessionTags)
        .where(and(eq(sessionTags.sessionId, event.sessionId), eq(sessionTags.tag, subscriptionCrewTags.tag))),
    );
    const crewOf = db
      .select({
        subscriptionId: subscriptions.subscriptionId,
        active: active.mapWith(Boolean),
        listed: listed.mapWith(Boolean),
      })
      .from(subscriptions)
      .where(
        and(
          ne(subscriptions.sessionId, event.sessionId),
          subscriptionIsOpen(db),
          event.event === "SessionArchived" ? undefined : not(activeSubscriptionFor(db, event.sessionId)),
          not(unsharedCrewTag(db, subscriptions.subscriptionId, tag)),
        ),
      )
      .all();
    for (const { subscriptionId, active, listed } of crewOf) {
      if (!active) continue;
      if (event.event === "TurnCompleted") {
        db.update(subscriptions)
          .set({ crewFailuresInARow: 0, updatedAt: now })
          .where(eq(subscriptions.subscriptionId, subscriptionId))
          .run();
      }
      if ((event.event === "TurnFailed" && !capacityFailure(event.reason)) || event.event === "SessionFailed") {
        db.update(subscriptions)
          .set({ crewFailuresInARow: sql`${subscriptions.crewFailuresInARow} + 1`, updatedAt: now })
          .where(eq(subscriptions.subscriptionId, subscriptionId))
          .run();
      }
      if (listed) this.deliverIfDue(subscriptionId, now);
    }
  }

  private pauseCreditExhausted(subscriptionId: string, turnId: string, now: number): void {
    const row = this.subscriptionRow(subscriptionId);
    if (row === null) throw new Error(`subscription ${subscriptionId} vanished before its CreditExhausted pause`);
    this.pause(row, { kind: "CreditExhausted", turnId }, now);
  }

  private countStartRefusal(subscriptionId: string, now: number): boolean {
    const counted = durableDb(this.ctx.storage, tenantSchema)
      .update(subscriptions)
      .set({ startRefusalsInARow: sql`${subscriptions.startRefusalsInARow} + 1`, updatedAt: now })
      .where(eq(subscriptions.subscriptionId, subscriptionId))
      .returning({ count: subscriptions.startRefusalsInARow })
      .get();
    if (counted === undefined) throw new Error(`subscription ${subscriptionId} vanished while it counted a failure`);
    if (counted.count < START_REFUSAL_LIMIT) return false;
    const row = this.subscriptionRow(subscriptionId);
    if (row === null) throw new Error(`subscription ${subscriptionId} vanished before its StartsRefused pause`);
    this.pause(row, { kind: "StartsRefused" }, now);
    return true;
  }
}
