import {
  type CompleteSubscriptionResultSchema,
  type CreateSubscriptionInputSchema,
  type CreateSubscriptionResultSchema,
  HostArchitectureSchema,
  type PauseSubscriptionResultSchema,
  type ResumeSubscriptionResultSchema,
  type SubscriptionFilterSchema,
  type SubscriptionPauseReasonSchema,
  SubscriptionSchema,
} from "@tumpel/schemas";
import {
  and,
  type Column,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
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
import { alias } from "drizzle-orm/sqlite-core";
import type { z } from "zod";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { boundValue, inJsonList, jsonEach, jsonEachValue } from "./db/values.ts";
import { DELIVERY_BATCH, type DeliveryBatch, deliveryPrompt, subscriptionPrompt } from "./delivery-prompt.ts";
import type { HostRecord } from "./hosts";
import { newId } from "./id.ts";
import { carries, placeOn, pressureOn } from "./placement.ts";
import { epochMillis } from "./tenant-alarm.ts";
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
type Created = z.infer<typeof CreateSubscriptionResultSchema>["created"];
type Paused = z.infer<typeof PauseSubscriptionResultSchema>["paused"];
type Resumed = z.infer<typeof ResumeSubscriptionResultSchema>["resumed"];
type Completed = z.infer<typeof CompleteSubscriptionResultSchema>["completed"];
type TenantDb = DurableDb<typeof tenantSchema>;

const {
  eventSessions,
  events,
  sessionTags,
  sessions,
  subscriptionActives,
  subscriptionCreditExhaustedPauses,
  subscriptionCrewFailingPauses,
  subscriptionCrewTags,
  subscriptionDeliveryFailedPauses,
  subscriptionEnds,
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
  subscriptions,
  triggerScheduleDues,
  triggerSchedulePauses,
  triggerSessionTargets,
  triggers,
  turnFailures,
  turnFolds,
  turnResends,
  turns,
} = tenantSchema;

const DELIVERY_FAILURE_LIMIT = 3;
const IN_FLIGHT = ["Offered", "Running"];
type SavedBatch = { kind: "Saved"; prompt: string; lastEventId: number; failedTurnId: string | null };
const FAILURE_CATEGORIES = {
  StartsRefused: { counter: "startRefusalsInARow", limit: 10 },
} as const;

const STATE_TABLES = [
  subscriptionActives,
  subscriptionRequestedPauses,
  subscriptionDeliveryFailedPauses,
  subscriptionCreditExhaustedPauses,
  subscriptionCrewFailingPauses,
  subscriptionStartsRefusedPauses,
];

const own = alias(subscriptions, "own");
const ownActive = alias(subscriptionActives, "own_active");
const carrierTurn = alias(turns, "carrier");

const eventName = sql<string>`json_extract(${events.payload}, '$.event')`;
const callerSession = sql<string>`json_extract(${events.payload}, '$.caller.sessionId')`;

const selectSubscriptions = (db: TenantDb) =>
  db
    .select({
      subscriptionId: subscriptions.subscriptionId,
      sessionId: subscriptions.sessionId,
      prompt: subscriptions.prompt,
      goal: subscriptions.goal,
      expiresAt: subscriptions.expiresAt,
      cursorEventId: subscriptions.cursorEventId,
      crewFailuresInARow: subscriptions.crewFailuresInARow,
      deliveryFailuresInARow: subscriptions.deliveryFailuresInARow,
      createdAt: subscriptions.createdAt,
      updatedAt: subscriptions.updatedAt,
      active: subscriptionActives.subscriptionId,
      requestedMessage: subscriptionRequestedPauses.message,
      requestedAt: subscriptionRequestedPauses.pausedAt,
      deliveryFailedTurnId: subscriptionDeliveryFailedPauses.turnId,
      deliveryFailedAt: subscriptionDeliveryFailedPauses.pausedAt,
      creditExhaustedTurnId: subscriptionCreditExhaustedPauses.turnId,
      creditExhaustedAt: subscriptionCreditExhaustedPauses.pausedAt,
      crewFailingAt: subscriptionCrewFailingPauses.pausedAt,
      startsRefusedAt: subscriptionStartsRefusedPauses.pausedAt,
      endReason: subscriptionEnds.reason,
      endedAt: subscriptionEnds.endedAt,
    })
    .from(subscriptions)
    .leftJoin(subscriptionActives, eq(subscriptionActives.subscriptionId, subscriptions.subscriptionId))
    .leftJoin(subscriptionRequestedPauses, eq(subscriptionRequestedPauses.subscriptionId, subscriptions.subscriptionId))
    .leftJoin(
      subscriptionDeliveryFailedPauses,
      eq(subscriptionDeliveryFailedPauses.subscriptionId, subscriptions.subscriptionId),
    )
    .leftJoin(
      subscriptionCreditExhaustedPauses,
      eq(subscriptionCreditExhaustedPauses.subscriptionId, subscriptions.subscriptionId),
    )
    .leftJoin(
      subscriptionCrewFailingPauses,
      eq(subscriptionCrewFailingPauses.subscriptionId, subscriptions.subscriptionId),
    )
    .leftJoin(
      subscriptionStartsRefusedPauses,
      eq(subscriptionStartsRefusedPauses.subscriptionId, subscriptions.subscriptionId),
    )
    .leftJoin(subscriptionEnds, eq(subscriptionEnds.subscriptionId, subscriptions.subscriptionId));

type StoredSubscription = ReturnType<ReturnType<typeof selectSubscriptions>["all"]>[number];
type Variant = { state: Subscription["state"] } & Record<string, unknown>;

type SubscriptionRow = {
  subscriptionId: string;
  sessionId: string;
  prompt: string;
  goal: string;
  expiresAt: string;
  cursorEventId: number;
  crewFailuresInARow: number;
  deliveryFailuresInARow: number;
  createdAt: number;
  updatedAt: number;
  events: string[];
  crewTags: string[];
  state: Subscription["state"];
  variant: Variant;
};

const paused = (reason: Record<string, unknown>, pausedAt: string): Variant => ({ state: "Paused", reason, pausedAt });

const variantOf = (row: StoredSubscription): Variant => {
  if (row.active !== null) return { state: "Active" };
  if (row.requestedAt !== null) return paused({ kind: "ByRequest", message: row.requestedMessage }, row.requestedAt);
  if (row.deliveryFailedAt !== null) {
    return paused({ kind: "DeliveryFailed", turnId: row.deliveryFailedTurnId }, row.deliveryFailedAt);
  }
  if (row.creditExhaustedAt !== null) {
    return paused({ kind: "CreditExhausted", turnId: row.creditExhaustedTurnId }, row.creditExhaustedAt);
  }
  if (row.crewFailingAt !== null) return paused({ kind: "CrewFailing" }, row.crewFailingAt);
  if (row.startsRefusedAt !== null) return paused({ kind: "StartsRefused" }, row.startsRefusedAt);
  if (row.endedAt !== null) return { state: "Ended", reason: row.endReason, endedAt: row.endedAt };
  throw new Error(`subscription ${row.subscriptionId} has no state`);
};

const STATE_FILTERS: Record<Subscription["state"], SQL | undefined> = {
  Active: isNotNull(subscriptionActives.subscriptionId),
  Paused: or(
    isNotNull(subscriptionRequestedPauses.subscriptionId),
    isNotNull(subscriptionDeliveryFailedPauses.subscriptionId),
    isNotNull(subscriptionCreditExhaustedPauses.subscriptionId),
    isNotNull(subscriptionCrewFailingPauses.subscriptionId),
    isNotNull(subscriptionStartsRefusedPauses.subscriptionId),
  ),
  Ended: isNotNull(subscriptionEnds.subscriptionId),
};

const toSubscription = (tenantId: string, row: SubscriptionRow): Subscription => {
  const { variant, ...base } = row;
  return SubscriptionSchema.parse({ ...base, tenantId, ...variant });
};

const live = (db: TenantDb): SQL =>
  notExists(
    db
      .select({ subscriptionId: subscriptionEnds.subscriptionId })
      .from(subscriptionEnds)
      .where(eq(subscriptionEnds.subscriptionId, subscriptions.subscriptionId)),
  );

const isActive = (db: TenantDb): SQL =>
  exists(
    db
      .select({ subscriptionId: subscriptionActives.subscriptionId })
      .from(subscriptionActives)
      .where(eq(subscriptionActives.subscriptionId, subscriptions.subscriptionId)),
  );

const listens = (db: TenantDb, event: string): SQL =>
  exists(
    db
      .select({ event: subscriptionEvents.event })
      .from(subscriptionEvents)
      .where(
        and(eq(subscriptionEvents.subscriptionId, subscriptions.subscriptionId), eq(subscriptionEvents.event, event)),
      ),
  );

const ownsActive = (db: TenantDb, sessionId: string | Column | SQL): SQL =>
  exists(
    db
      .select({ subscriptionId: own.subscriptionId })
      .from(own)
      .innerJoin(ownActive, eq(ownActive.subscriptionId, own.subscriptionId))
      .where(eq(own.sessionId, sessionId)),
  );

const carriesCrew = (db: TenantDb, subscriptionId: string | Column, carried: SQL): SQL =>
  notExists(
    db
      .select({ tag: subscriptionCrewTags.tag })
      .from(subscriptionCrewTags)
      .where(and(eq(subscriptionCrewTags.subscriptionId, subscriptionId), not(carried))),
  );

const sessionCarriesTag = (db: TenantDb, sessionId: string | Column): SQL =>
  exists(
    db
      .select({ tag: sessionTags.tag })
      .from(sessionTags)
      .where(and(eq(sessionTags.sessionId, sessionId), eq(sessionTags.tag, subscriptionCrewTags.tag))),
  );

const carrier = (db: TenantDb, turnId: Column): SQL<string> =>
  sql<string>`COALESCE(${db.select({ headTurnId: turnFolds.headTurnId }).from(turnFolds).where(eq(turnFolds.turnId, turnId))}, ${turnId})`;

const foldedInto = (db: TenantDb, column: Column, turnId: string): SQL | undefined =>
  or(
    eq(column, turnId),
    inArray(column, db.select({ turnId: turnFolds.turnId }).from(turnFolds).where(eq(turnFolds.headTurnId, turnId))),
  );

const refusalMatch = (db: TenantDb, subscriptionId: string | Column, ownerSession: SQLWrapper): SQL | undefined =>
  or(
    eq(callerSession, ownerSession),
    and(
      not(ownsActive(db, callerSession)),
      carriesCrew(
        db,
        subscriptionId,
        sql`${subscriptionCrewTags.tag} IN (SELECT value FROM json_each(${events.payload}, '$.crewTags'))`,
      ),
    ),
  );

const nothingToWake = (db: TenantDb, sessionId: string): SQL | undefined =>
  and(
    notExists(
      db
        .select({ turnId: turns.turnId })
        .from(turns)
        .where(and(eq(turns.sessionId, sessionId), inArray(turns.state, IN_FLIGHT))),
    ),
    notExists(
      db
        .select({ turnId: turns.turnId })
        .from(turns)
        .where(
          and(
            inArray(turns.state, IN_FLIGHT),
            ne(turns.sessionId, sessionId),
            carriesCrew(db, subscriptions.subscriptionId, sessionCarriesTag(db, turns.sessionId)),
            not(ownsActive(db, turns.sessionId)),
          ),
        ),
    ),
    notExists(
      db
        .select({ triggerId: triggerSessionTargets.triggerId })
        .from(triggerSessionTargets)
        .innerJoin(triggers, eq(triggers.triggerId, triggerSessionTargets.triggerId))
        .where(
          and(
            eq(triggerSessionTargets.sessionId, sessionId),
            or(
              ne(triggers.source, "Schedule"),
              and(
                exists(
                  db
                    .select({ triggerId: triggerScheduleDues.triggerId })
                    .from(triggerScheduleDues)
                    .where(eq(triggerScheduleDues.triggerId, triggers.triggerId)),
                ),
                notExists(
                  db
                    .select({ triggerId: triggerSchedulePauses.triggerId })
                    .from(triggerSchedulePauses)
                    .where(eq(triggerSchedulePauses.triggerId, triggers.triggerId)),
                ),
              ),
            ),
          ),
        ),
    ),
  );

const matchedEvents = (db: TenantDb, subscriptionId: string, cursorEventId: number) => {
  const ownerSession = db
    .select({ sessionId: subscriptions.sessionId })
    .from(subscriptions)
    .where(eq(subscriptions.subscriptionId, subscriptionId));
  const crew = and(
    isNotNull(eventSessions.eventId),
    ne(eventSessions.sessionId, ownerSession),
    or(eq(eventName, "SessionArchived"), not(ownsActive(db, eventSessions.sessionId))),
    carriesCrew(
      db,
      subscriptionId,
      sql`${subscriptionCrewTags.tag} IN (SELECT value FROM json_each(${eventSessions.tags}))`,
    ),
  );
  const signalled = exists(
    db
      .select({ subscriptionId: subscriptionRoomSignals.subscriptionId })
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
      .select({ subscriptionId: subscriptionIdleSignals.subscriptionId })
      .from(subscriptionIdleSignals)
      .where(
        and(
          eq(subscriptionIdleSignals.subscriptionId, subscriptionId),
          eq(subscriptionIdleSignals.signalEventId, events.eventId),
        ),
      ),
  );
  return db
    .select({ event_id: events.eventId, payload: events.payload, created_at: events.createdAt })
    .from(events)
    .leftJoin(eventSessions, eq(eventSessions.eventId, events.eventId))
    .where(
      and(
        gt(events.eventId, cursorEventId),
        or(
          and(eq(eventName, "TriggerStartRefused"), eq(eventSessions.sessionId, ownerSession)),
          and(
            inArray(
              eventName,
              db
                .select({ event: subscriptionEvents.event })
                .from(subscriptionEvents)
                .where(eq(subscriptionEvents.subscriptionId, subscriptionId)),
            ),
            sql`CASE ${eventName}
              WHEN 'StartRefused' THEN ${refusalMatch(db, subscriptionId, ownerSession)}
              WHEN 'CapacityAvailable' THEN ${signalled}
              WHEN 'SessionIdle' THEN ${or(idle, crew)}
              ELSE ${crew} END`,
          ),
        ),
      ),
    );
};

const iso = (epochMs: number): string => new Date(epochMs).toISOString();

export abstract class TenantSubscriptions extends TenantSessions {
  private due: Set<string> | null = null;
  private released = new Map<string, ReleaseCode>();
  private subscriptionAlarmDirty = false;

  private subscriptionDb(): TenantDb {
    return durableDb(this.ctx.storage, tenantSchema);
  }

  protected takeSubscriptionAlarmDirty(): boolean {
    const dirty = this.subscriptionAlarmDirty;
    this.subscriptionAlarmDirty = false;
    return dirty;
  }

  protected getSubscription(tenantId: string, subscriptionId: string): Subscription | null {
    const row = this.subscriptionRow(subscriptionId);
    return row === null ? null : toSubscription(tenantId, row);
  }

  protected listSubscriptions(tenantId: string, filter: SubscriptionFilter): Subscription[] {
    return this.subscriptionRows(
      and(
        filter.sessionId === undefined ? undefined : eq(subscriptions.sessionId, filter.sessionId),
        filter.state === undefined ? undefined : STATE_FILTERS[filter.state],
      ),
    ).map((row) => toSubscription(tenantId, row));
  }

  protected createSubscription(tenantId: string, create: SubscriptionCreate, now: number): Created {
    const db = this.subscriptionDb();
    const session = db
      .select({ state: sessions.state })
      .from(sessions)
      .where(eq(sessions.sessionId, create.sessionId))
      .get();
    if (session === undefined) return { kind: "NotFound" };
    if (session.state === "Archived") return { kind: "Archived" };
    if (session.state === "Failed") return { kind: "Failed" };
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
    if (row.state === "Paused") {
      if (row.crewTags.length > 0) {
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
      const db = this.subscriptionDb();
      this.ctx.storage.transactionSync(() => {
        this.clearState(subscriptionId);
        db.delete(subscriptionSessionFailures)
          .where(eq(subscriptionSessionFailures.subscriptionId, subscriptionId))
          .run();
        db.insert(subscriptionActives).values({ subscriptionId }).run();
        db.update(subscriptions)
          .set({ crewFailuresInARow: 0, deliveryFailuresInARow: 0, startRefusalsInARow: 0, updatedAt: now })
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
      this.subscriptionDb().delete(subscriptions).where(eq(subscriptions.subscriptionId, subscriptionId)).run();
    });
    this.subscriptionAlarmDirty = true;
    return true;
  }

  protected personaCrewSubscriptionIds(personaId: string): string[] {
    const db = this.subscriptionDb();
    return db
      .select({ subscriptionId: subscriptions.subscriptionId })
      .from(subscriptions)
      .innerJoin(sessions, eq(sessions.sessionId, subscriptions.sessionId))
      .where(
        and(
          eq(sessions.personaId, personaId),
          live(db),
          exists(
            db
              .select({ tag: subscriptionCrewTags.tag })
              .from(subscriptionCrewTags)
              .where(eq(subscriptionCrewTags.subscriptionId, subscriptions.subscriptionId)),
          ),
        ),
      )
      .orderBy(subscriptions.createdAt, subscriptions.subscriptionId)
      .all()
      .map((row) => row.subscriptionId);
  }

  protected expireSubscriptions(now: number): void {
    const db = this.subscriptionDb();
    const due = db
      .select({ subscriptionId: subscriptions.subscriptionId })
      .from(subscriptions)
      .where(and(live(db), lte(epochMillis(subscriptions.expiresAt), now)))
      .all();
    for (const { subscriptionId } of due) {
      const row = this.subscriptionRow(subscriptionId);
      if (row === null) throw new Error(`subscription ${subscriptionId} vanished while it expired`);
      this.ctx.storage.transactionSync(() => this.end(row, "Expired", now));
    }
  }

  protected crewTagsOf(sessionId: string): string[] {
    return this.subscriptionDb()
      .selectDistinct({ tag: subscriptionCrewTags.tag })
      .from(subscriptionCrewTags)
      .innerJoin(subscriptions, eq(subscriptions.subscriptionId, subscriptionCrewTags.subscriptionId))
      .innerJoin(subscriptionActives, eq(subscriptionActives.subscriptionId, subscriptionCrewTags.subscriptionId))
      .where(eq(subscriptions.sessionId, sessionId))
      .orderBy(subscriptionCrewTags.tag)
      .all()
      .map((row) => row.tag);
  }

  protected subscribed(sessionId: string): boolean {
    return (
      this.subscriptionDb()
        .select({ subscriptionId: subscriptions.subscriptionId })
        .from(subscriptions)
        .innerJoin(subscriptionActives, eq(subscriptionActives.subscriptionId, subscriptions.subscriptionId))
        .where(eq(subscriptions.sessionId, sessionId))
        .get() !== undefined
    );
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
    const db = this.subscriptionDb();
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
    const db = this.subscriptionDb();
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
          nothingToWake(db, event.sessionId),
          notExists(
            db
              .select({ turnId: subscriptionIdleWakeTurns.turnId })
              .from(subscriptionIdleWakeTurns)
              .where(
                and(
                  eq(subscriptionIdleWakeTurns.subscriptionId, subscriptions.subscriptionId),
                  foldedInto(db, subscriptionIdleWakeTurns.turnId, event.turnId),
                ),
              ),
          ),
          notExists(
            db
              .select({ turnId: turns.turnId })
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
          notExists(
            db
              .select({ turnId: turnResends.turnId })
              .from(turnResends)
              .where(eq(turnResends.sessionId, event.sessionId)),
          ),
        ),
      )
      .all();
    for (const { subscriptionId } of waiting) {
      db.insert(subscriptionIdleSignals)
        .values({ subscriptionId, signalEventId: eventId })
        .onConflictDoUpdate({
          target: subscriptionIdleSignals.subscriptionId,
          set: { signalEventId: sql`excluded.signal_event_id` },
        })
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
    const sized = this.subscriptionDb()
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
    const db = this.subscriptionDb();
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
      for (const { subscriptionId } of db
        .select({ subscriptionId: subscriptionRoomWaitHosts.subscriptionId })
        .from(subscriptionRoomWaitHosts)
        .where(eq(subscriptionRoomWaitHosts.hostId, hostId))
        .all())
        fitting.add(subscriptionId);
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
            subscriptionId: jsonEachValue("subscriptionId"),
            signalEventId: boundValue("signalEventId", eventId),
          })
          .from(jsonEach(ids))
          .where(sql`true`),
      )
      .onConflictDoUpdate({
        target: subscriptionRoomSignals.subscriptionId,
        set: { signalEventId: sql`excluded.signal_event_id` },
      })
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
    const db = this.subscriptionDb();
    const recipients = db
      .select({
        subscriptionId: subscriptions.subscriptionId,
        active: isActive(db).mapWith(Boolean),
        listed: listens(db, "StartRefused").mapWith(Boolean),
        waitsForRoom: listens(db, "CapacityAvailable").mapWith(Boolean),
      })
      .from(subscriptions)
      .innerJoin(events, eq(events.eventId, eventId))
      .where(and(live(db), refusalMatch(db, subscriptions.subscriptionId, subscriptions.sessionId)))
      .orderBy(subscriptions.subscriptionId)
      .all();
    for (const { subscriptionId, active, listed, waitsForRoom } of recipients) {
      if (room && waitsForRoom && launch !== null) {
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
                  subscriptionId: boundValue("subscriptionId", subscriptionId),
                  architecture: jsonEachValue("architecture"),
                  boxMemoryMib: boundValue("boxMemoryMib", launch.box.boxMemoryMib),
                  boxDiskMib: boundValue("boxDiskMib", launch.box.boxDiskMib),
                })
                .from(jsonEach(launch.architectures))
                .where(sql`true`),
            )
            .onConflictDoNothing()
            .run();
        }
      }
      if (active && !this.countFailure(subscriptionId, "StartsRefused", now) && listed) {
        this.deliverIfDue(subscriptionId, now);
      }
    }
  }

  private acknowledgeDelivery(subscriptionId: string, lastEventId: number): void {
    const db = this.subscriptionDb();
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

  private deliveryTurn(turnId: string): { subscriptionId: string } | undefined {
    return this.subscriptionDb()
      .select({ subscriptionId: subscriptionTurns.subscriptionId })
      .from(subscriptionTurns)
      .where(eq(subscriptionTurns.turnId, turnId))
      .get();
  }

  protected override promptSource(turnId: string): string {
    const delivery = this.deliveryTurn(turnId);
    if (delivery === undefined) return super.promptSource(turnId);
    return `the events of subscription ${delivery.subscriptionId}`;
  }

  protected override resends(turnId: string): boolean {
    return this.deliveryTurn(turnId) === undefined;
  }

  protected override survivesArchive(turnId: string): boolean {
    const db = this.subscriptionDb();
    return (
      db
        .select({ turnId: subscriptionTurns.turnId })
        .from(subscriptionTurns)
        .where(eq(carrier(db, subscriptionTurns.turnId), turnId))
        .get() !== undefined
    );
  }

  private delivery(turnId: string): { subscription: SubscriptionRow; composed: number; prompt: string } | null {
    const delivery = this.subscriptionDb()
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
    const db = this.subscriptionDb();
    const { subscriptionId } = row;
    const tenantId = this.ctx.id.name;
    if (tenantId === undefined) throw new Error("the tenant Durable Object composes a delivery turn but has no name");
    const plan = subscriptionPrompt(row.prompt, row.goal);
    const failed = db
      .select({ turnId: subscriptionTurns.turnId, prompt: turns.prompt, lastEventId: subscriptionTurns.lastEventId })
      .from(subscriptionTurns)
      .innerJoin(turns, eq(turns.turnId, subscriptionTurns.turnId))
      .innerJoin(carrierTurn, eq(carrierTurn.turnId, carrier(db, subscriptionTurns.turnId)))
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
    const db = this.subscriptionDb();
    if (batch.failedTurnId !== null) {
      db.insert(subscriptionIdleWakeTurns)
        .select(
          db
            .select({ turnId: boundValue("turnId", turnId), subscriptionId: subscriptionIdleWakeTurns.subscriptionId })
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

  private subscriptionRows(where: SQL | undefined): SubscriptionRow[] {
    const db = this.subscriptionDb();
    const rows = selectSubscriptions(db)
      .where(where)
      .orderBy(subscriptions.createdAt, subscriptions.subscriptionId)
      .all();
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.subscriptionId);
    const listened = db
      .select()
      .from(subscriptionEvents)
      .where(inJsonList(subscriptionEvents.subscriptionId, ids))
      .orderBy(subscriptionEvents.event)
      .all();
    const tags = db
      .select()
      .from(subscriptionCrewTags)
      .where(inJsonList(subscriptionCrewTags.subscriptionId, ids))
      .orderBy(subscriptionCrewTags.tag)
      .all();
    return rows.map((row) => {
      const variant = variantOf(row);
      return {
        subscriptionId: row.subscriptionId,
        sessionId: row.sessionId,
        prompt: row.prompt,
        goal: row.goal,
        expiresAt: row.expiresAt,
        cursorEventId: row.cursorEventId,
        crewFailuresInARow: row.crewFailuresInARow,
        deliveryFailuresInARow: row.deliveryFailuresInARow,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        events: listened.filter((each) => each.subscriptionId === row.subscriptionId).map((each) => each.event),
        crewTags: tags.filter((each) => each.subscriptionId === row.subscriptionId).map((each) => each.tag),
        state: variant.state,
        variant,
      };
    });
  }

  private subscriptionRow(subscriptionId: string): SubscriptionRow | null {
    const [row] = this.subscriptionRows(eq(subscriptions.subscriptionId, subscriptionId));
    return row ?? null;
  }

  private presentSubscription(tenantId: string, subscriptionId: string): Subscription {
    const subscription = this.getSubscription(tenantId, subscriptionId);
    if (subscription === null) throw new Error(`subscription ${subscriptionId} vanished while it was read back`);
    return subscription;
  }

  private openSubscriptions(sessionId: string): SubscriptionRow[] {
    return this.subscriptionRows(eq(subscriptions.sessionId, sessionId)).filter((row) => row.state !== "Ended");
  }

  private deliverIfDue(subscriptionId: string, now: number): string | null {
    const db = this.subscriptionDb();
    const row = db
      .select({
        sessionId: subscriptions.sessionId,
        hostId: sessions.hostId,
        boxId: sessions.boxId,
        principalId: sessions.principalId,
        prompt: subscriptions.prompt,
        cursorEventId: subscriptions.cursorEventId,
        saved: exists(
          db
            .select({ turnId: subscriptionTurns.turnId })
            .from(subscriptionTurns)
            .where(
              and(
                eq(subscriptionTurns.subscriptionId, subscriptions.subscriptionId),
                eq(subscriptionTurns.composed, 1),
              ),
            ),
        ).mapWith(Boolean),
      })
      .from(subscriptions)
      .innerJoin(subscriptionActives, eq(subscriptionActives.subscriptionId, subscriptions.subscriptionId))
      .leftJoin(sessions, eq(sessions.sessionId, subscriptions.sessionId))
      .where(
        and(
          eq(subscriptions.subscriptionId, subscriptionId),
          notExists(
            db
              .select({ turnId: subscriptionTurns.turnId })
              .from(subscriptionTurns)
              .innerJoin(turns, eq(turns.turnId, carrier(db, subscriptionTurns.turnId)))
              .where(
                and(
                  eq(subscriptionTurns.subscriptionId, subscriptions.subscriptionId),
                  inArray(turns.state, IN_FLIGHT),
                ),
              ),
          ),
        ),
      )
      .get();
    if (row === undefined) return null;
    if (!row.saved && matchedEvents(db, subscriptionId, row.cursorEventId).limit(1).get() === undefined) return null;
    if (row.hostId === null || row.boxId === null || row.principalId === null) {
      throw new Error(`subscription ${subscriptionId} lost its session while it queued a turn`);
    }
    const turn = this.newTurn(
      { session_id: row.sessionId, principal_id: row.principalId },
      row.hostId,
      row.boxId,
      { prompt: row.prompt },
      now,
    );
    db.insert(subscriptionTurns).values({ turnId: turn.turn_id, subscriptionId }).run();
    this.due?.add(row.sessionId);
    return turn.turn_id;
  }

  private cancelDelivery(row: SubscriptionRow, now: number): void {
    const db = this.subscriptionDb();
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
    const db = this.subscriptionDb();
    const { subscriptionId } = row;
    const pausedAt = iso(now);
    this.cancelDelivery(row, now);
    this.clearState(subscriptionId);
    db.delete(subscriptionSessionFailures).where(eq(subscriptionSessionFailures.subscriptionId, subscriptionId)).run();
    db.update(subscriptions).set({ updatedAt: now }).where(eq(subscriptions.subscriptionId, subscriptionId)).run();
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
    this.appendEvent({ event: "SubscriptionPaused", subscriptionId, sessionId: row.sessionId, reason }, now);
  }

  private clearState(subscriptionId: string): void {
    const db = this.subscriptionDb();
    for (const table of STATE_TABLES) db.delete(table).where(eq(table.subscriptionId, subscriptionId)).run();
  }

  private end(row: SubscriptionRow, reason: EndReason, now: number): void {
    this.subscriptionAlarmDirty = true;
    const db = this.subscriptionDb();
    const { subscriptionId } = row;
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
    this.appendEvent({ event: "SubscriptionEnded", subscriptionId, sessionId: row.sessionId, reason }, now);
  }

  protected override turnSettled(settled: TurnSettled, now: number): void {
    super.turnSettled(settled, now);
    const db = this.subscriptionDb();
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
    const db = this.subscriptionDb();
    const carried = db
      .select({
        turnId: subscriptionTurns.turnId,
        subscriptionId: subscriptionTurns.subscriptionId,
        composed: subscriptionTurns.composed,
        lastEventId: subscriptionTurns.lastEventId,
      })
      .from(subscriptionTurns)
      .where(foldedInto(db, subscriptionTurns.turnId, settled.turnId))
      .orderBy(subscriptionTurns.turnId)
      .all();
    for (const delivery of carried) this.deliverySettled(settled, delivery, now);
  }

  private deliverySettled(
    settled: TurnSettled,
    delivery: { turnId: string; subscriptionId: string; composed: number; lastEventId: number },
    now: number,
  ): void {
    const db = this.subscriptionDb();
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
    const db = this.subscriptionDb();
    const crewOf = db
      .select({
        subscriptionId: subscriptions.subscriptionId,
        active: isActive(db).mapWith(Boolean),
        listed: listens(db, event.event).mapWith(Boolean),
      })
      .from(subscriptions)
      .where(
        and(
          ne(subscriptions.sessionId, event.sessionId),
          live(db),
          event.event === "SessionArchived" ? undefined : not(ownsActive(db, event.sessionId)),
          carriesCrew(db, subscriptions.subscriptionId, sessionCarriesTag(db, event.sessionId)),
        ),
      )
      .all();
    for (const crew of crewOf) {
      const { subscriptionId } = crew;
      if (!crew.active) continue;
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
      if (crew.listed) this.deliverIfDue(subscriptionId, now);
    }
  }

  private pauseCreditExhausted(subscriptionId: string, turnId: string, now: number): void {
    const row = this.subscriptionRow(subscriptionId);
    if (row === null) throw new Error(`subscription ${subscriptionId} vanished before its CreditExhausted pause`);
    this.pause(row, { kind: "CreditExhausted", turnId }, now);
  }

  private countFailure(subscriptionId: string, category: keyof typeof FAILURE_CATEGORIES, now: number): boolean {
    const { counter, limit } = FAILURE_CATEGORIES[category];
    const counted = this.subscriptionDb()
      .update(subscriptions)
      .set({ [counter]: sql`${subscriptions[counter]} + 1`, updatedAt: now })
      .where(eq(subscriptions.subscriptionId, subscriptionId))
      .returning({ count: subscriptions[counter] })
      .get();
    if (counted === undefined) throw new Error(`subscription ${subscriptionId} vanished while it counted a failure`);
    if (counted.count < limit) return false;
    const row = this.subscriptionRow(subscriptionId);
    if (row === null) throw new Error(`subscription ${subscriptionId} vanished before its ${category} pause`);
    this.pause(row, { kind: category }, now);
    return true;
  }
}
