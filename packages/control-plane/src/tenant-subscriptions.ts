import {
  type CompleteSubscriptionResultSchema,
  type CreateSubscriptionInputSchema,
  type PauseSubscriptionResultSchema,
  type ResumeSubscriptionResultSchema,
  type SubscriptionFilterSchema,
  type SubscriptionPauseReasonSchema,
  SubscriptionReportSchema,
  SubscriptionSchema,
  SubscriptionSummarySchema,
  TurnJudgedEventSchema,
  type WorkTaskSchema,
} from "@tumpel/schemas";
import { and, eq, lte, ne, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { epochMillis } from "./db/values.ts";
import {
  ALWAYS_DELIVERED,
  DELIVERY_BATCH,
  type DeliveryBatch,
  deliveryPrompt,
  subscriptionPrompt,
} from "./delivery-prompt.ts";
import { type FoldCandidate, foldPrompts, type PromptFragment, withGoal } from "./fold-prompt.ts";
import type { HostRecord } from "./hosts";
import { newId } from "./id.ts";
import { keyset, orderedBy, PAGE_LIMIT, pageOf, searched, TIMESTAMP_ORDER } from "./paging.ts";
import { carries, placeOn, pressureOn } from "./placement.ts";
import { type PromptText, promptKey, promptText, type StoredPrompt, shownText, type Texts } from "./prompts.ts";
import { noticeOf } from "./refused-wakes.ts";
import { subscriptionSettingsOf } from "./subscription-settings.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import { changedDues } from "./tenant-due.ts";
import type { NewTenantEvent } from "./tenant-events.ts";
import type { LineTurn } from "./tenant-line.ts";
import {
  type DeliveredEvent,
  deliveredEventsOf,
  everySubscription,
  inFlight,
  type SessionRecord,
  type StoredEvent,
  type SubscriptionDetails,
  type SubscriptionRecord,
  type TurnDetails,
  type TurnRecord,
  toDeliveredEvents,
  toSubscriptionRecord,
} from "./tenant-records.ts";
import {
  type FragmentPrompt,
  type Launch,
  type Lined,
  type OfferedPrompt,
  type ReleaseCode,
  type Session,
  TenantSessions,
  type TurnRow,
  type TurnSettled,
  toSessionRow,
} from "./tenant-sessions.ts";
import { capacityFailure, nonTransientPauseMessage, REPEATED_NON_TRANSIENT_FAILURE_LIMIT } from "./turn-failures.ts";
import { takeResend } from "./turn-resend.ts";
import { wakingSessions } from "./wake-records.ts";

export type Subscription = z.infer<typeof SubscriptionSchema>;
type SubscriptionCreate = z.infer<typeof CreateSubscriptionInputSchema>["subscription"];
type SubscriptionSummary = z.infer<typeof SubscriptionSummarySchema>;
type WorkTask = z.infer<typeof WorkTaskSchema>;
type SubscriptionFilter = z.infer<typeof SubscriptionFilterSchema>;
type PauseReason = z.infer<typeof SubscriptionPauseReasonSchema>;
type EndReason = Extract<Subscription, { state: "Ended" }>["reason"];
type Created = TenantResult<"createSubscription">["created"];
type Paused = z.infer<typeof PauseSubscriptionResultSchema>["paused"];
type Resumed = z.infer<typeof ResumeSubscriptionResultSchema>["resumed"];
type Completed = z.infer<typeof CompleteSubscriptionResultSchema>["completed"];

type Delivery = NonNullable<TurnDetails["subscription"]>;
type SavedBatch = { kind: "Saved"; prompt: string; lastEventId: number; events: DeliveredEvent[] };

const eventsOf = (subscriptionId: string): string => `the events of subscription ${subscriptionId}`;

const RELEASED = "releasedRoom/";
const DELIVERY_FAILURE_LIMIT = 3;
const START_REFUSAL_LIMIT = 10;
const EVENTS_LOST =
  "The session waited so long for a host that crew events may have left the event log unread. Delete this subscription and create a new one.";

const { crews, subscriptionRecords, subscriptionReports } = tenantSchema;

const RefusedForSchema = z.object({
  caller: z.object({ sessionId: z.string().optional() }),
  crewTags: z.array(z.string()),
});

const JudgedSchema = TurnJudgedEventSchema.pick({ foremanSessionId: true, atRest: true, verdicts: true });

const toSubscription = (tenantId: string, record: SubscriptionRecord): Subscription => {
  const { details, state, crewId, promptId, ...columns } = record;
  const { events, crewTags, spineItem, crewFailuresInARow, deliveryFailuresInARow, pause, end } = details;
  const text = shownText(columns.prompt, promptKey(tenantId, columns.subscriptionId, promptId));
  const shown = SubscriptionSchema.parse({
    ...columns,
    ...text,
    goal: text.promptFile ?? columns.goal,
    tenantId,
    crewId: crewId ?? undefined,
    spineItem,
    events,
    crewTags,
    crewFailuresInARow,
    deliveryFailuresInARow,
    state,
    ...(state === "Paused" ? pause : {}),
    ...(state === "Ended" ? end : {}),
  });
  return { ...shown, ...text };
};

export const carriesTags = ({ details: { crewTags } }: SubscriptionRecord, tags: readonly string[]): boolean =>
  crewTags.every((tag) => tags.includes(tag));

const refusalReaches = (
  subscription: SubscriptionRecord,
  payload: StoredEvent["payload"],
  subscribed: ReadonlySet<string>,
): boolean => {
  const { caller, crewTags } = RefusedForSchema.parse(payload);
  if (caller.sessionId === subscription.sessionId) return true;
  return (caller.sessionId === undefined || !subscribed.has(caller.sessionId)) && carriesTags(subscription, crewTags);
};

const inCrew = (
  subscription: SubscriptionRecord,
  event: { name: unknown; sessionId: string; tags: readonly string[] },
  subscribed: ReadonlySet<string>,
): boolean =>
  event.sessionId !== subscription.sessionId &&
  (event.name === "SessionArchived" || !subscribed.has(event.sessionId)) &&
  carriesTags(subscription, event.tags);

const verdictWakes = (
  subscription: SubscriptionRecord,
  payload: StoredEvent["payload"],
  tags: readonly string[],
): boolean => {
  const { foremanSessionId, atRest, verdicts } = JudgedSchema.parse(payload);
  return (
    foremanSessionId === subscription.sessionId &&
    carriesTags(subscription, tags) &&
    (atRest || verdicts.some(({ verdict }) => verdict !== "No"))
  );
};

const listened = ({ details: { events } }: SubscriptionRecord): string[] => [
  ...new Set([...events, ...ALWAYS_DELIVERED, "TurnJudged"]),
];

const holdsDelivery = (settled: TurnSettled): boolean =>
  settled.kind === "Failed" &&
  (settled.reason === "Cancelled" || settled.reason === "CreditExhausted" || capacityFailure(settled.reason));

const withRoomWait = (
  { details }: SubscriptionRecord,
  launch: Launch,
): NonNullable<SubscriptionDetails["roomWait"]> => {
  const { hostIds, sizes } = details.roomWait ?? { hostIds: [], sizes: [] };
  if ("hostId" in launch) return { sized: true, hostIds: [...new Set([...hostIds, launch.hostId])], sizes };
  const { boxMemoryMib, boxDiskMib } = launch.box;
  const asked = launch.architectures.filter(
    (architecture) =>
      !sizes.some(
        (size) =>
          size.architecture === architecture && size.boxMemoryMib === boxMemoryMib && size.boxDiskMib === boxDiskMib,
      ),
  );
  return {
    sized: true,
    hostIds,
    sizes: [...sizes, ...asked.map((architecture) => ({ architecture, boxMemoryMib, boxDiskMib }))],
  };
};

const iso = (epochMs: number): string => new Date(epochMs).toISOString();

export abstract class TenantSubscriptions extends TenantSessions {
  private offersDue: Set<string> | null = null;
  protected getSubscription(tenantId: string, subscriptionId: string): Subscription | null {
    const row = this.records.subscription(subscriptionId);
    return row === null ? null : this.presentSubscription(tenantId, subscriptionId);
  }

  private reportOf(subscriptionId: string): Subscription["report"] {
    const row = this.reportDb()
      .select()
      .from(subscriptionReports)
      .where(eq(subscriptionReports.subscriptionId, subscriptionId))
      .get();
    return row === undefined
      ? undefined
      : SubscriptionReportSchema.parse({
          title: row.title,
          tasks: JSON.parse(row.tasks),
          reportedAt: iso(row.reportedAt),
        });
  }

  private progressOf(subscriptionId: string): SubscriptionSummary["progress"] {
    const inState = (state: WorkTask["state"]): SQL<number> =>
      sql<number>`(select count(*) from json_each(${subscriptionReports.tasks}) where json_extract(value, '$.state') = ${state})`;
    const row = this.reportDb()
      .select({
        title: subscriptionReports.title,
        reportedAt: subscriptionReports.reportedAt,
        total: sql<number>`json_array_length(${subscriptionReports.tasks})`,
        done: inState("Done"),
        blocked: inState("Blocked"),
      })
      .from(subscriptionReports)
      .where(eq(subscriptionReports.subscriptionId, subscriptionId))
      .get();
    return row === undefined ? undefined : { ...row, reportedAt: iso(row.reportedAt) };
  }

  private reportDb(): DurableDb<typeof tenantSchema> {
    return durableDb(this.ctx.storage, tenantSchema);
  }

  protected reportSubscription({
    tenantId,
    subscriptionId,
    report,
    now,
  }: TenantInput<"reportSubscription">): TenantResult<"reportSubscription">["reported"] {
    const row = this.records.subscription(subscriptionId);
    if (row === null) return { kind: "NotFound" };
    if (row.state === "Ended") return { kind: "Ended", subscription: toSubscription(tenantId, row) };
    const replaced = { title: report.title, tasks: JSON.stringify(report.tasks), reportedAt: now };
    this.reportDb()
      .insert(subscriptionReports)
      .values({ subscriptionId, ...replaced })
      .onConflictDoUpdate({ target: subscriptionReports.subscriptionId, set: replaced })
      .run();
    return { kind: "Changed", subscription: this.presentSubscription(tenantId, subscriptionId) };
  }

  private planOf({ subscriptionId, promptId, prompt, goal }: SubscriptionRecord): Promise<PromptText> {
    return promptText(this.env.STORE, this.planKey({ subscriptionId, promptId }), { prompt, goal });
  }

  protected override async textsOf(sessionId: string): Promise<Map<string, PromptText>> {
    const texts = await super.textsOf(sessionId);
    for (const row of this.records.openSubscriptions(sessionId)) {
      const { failedDeliveryTurnId } = row.details;
      const failed = failedDeliveryTurnId === undefined ? null : this.records.presentTurn(failedDeliveryTurnId);
      if (failed !== null) texts.set(failed.turnId, await this.textOf(failed));
      texts.set(row.subscriptionId, await this.planOf(row));
    }
    return texts;
  }

  protected override promptFiles(tenantId: string, sessionId: string): string[] {
    const held = durableDb(this.ctx.storage, tenantSchema)
      .select({ subscriptionId: subscriptionRecords.subscriptionId, promptId: subscriptionRecords.promptId })
      .from(subscriptionRecords)
      .where(and(eq(subscriptionRecords.sessionId, sessionId), ne(subscriptionRecords.promptId, "")))
      .all();
    return [...super.promptFiles(tenantId, sessionId), ...held.map((row) => this.planKey(row))];
  }

  private planKey({ subscriptionId, promptId }: Pick<SubscriptionRecord, "subscriptionId" | "promptId">): string {
    return promptKey(this.tenantName(), subscriptionId, promptId);
  }

  protected async listSubscriptions({
    tenantId,
    filter,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
  }: TenantInput<"listSubscriptions">): Promise<TenantResult<"listSubscriptions">> {
    const field = orderedBy(order, TIMESTAMP_ORDER);
    const db = durableDb(this.ctx.storage, tenantSchema);
    const every = everySubscription(db);
    const page = keyset(order, every[field], every.subscriptionId, after);
    const { sessionId, state, crewId }: Partial<SubscriptionFilter> = filter;
    const rows = db
      .select()
      .from(every)
      .where(
        and(
          sessionId == null ? undefined : eq(every.sessionId, sessionId),
          state == null ? undefined : eq(every.state, state),
          crewId === undefined ? undefined : eq(every.crewId, crewId),
          searched(search, every.subscriptionId),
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
      (row) => ({ id: row.subscriptionId, key: row[field] }),
      async (row) => {
        const record = toSubscriptionRecord(row);
        const { goal } = await this.planOf(record);
        const progress = this.progressOf(record.subscriptionId);
        return SubscriptionSummarySchema.parse({ ...toSubscription(tenantId, record), goal, progress });
      },
    );
    return { subscriptions: await Promise.all(items), nextCursor };
  }

  protected async createSubscription(tenantId: string, create: SubscriptionCreate, now: number): Promise<Created> {
    const subscriptionId = newId();
    const plan = await this.writePrompt(subscriptionId, { prompt: create.prompt, goal: create.goal });
    const refused = this.addSubscription(subscriptionId, create, plan, now);
    if (refused === null) return { kind: "Created", subscription: this.presentSubscription(tenantId, subscriptionId) };
    await this.deleteObjects([this.planKey({ subscriptionId, promptId: plan.promptId })]);
    return refused;
  }

  private addSubscription(
    subscriptionId: string,
    create: SubscriptionCreate,
    { prompt, goal = "", promptId }: StoredPrompt,
    now: number,
  ): Exclude<Created, { kind: "Created" }> | null {
    const session = this.sessionOrStart(create.sessionId);
    if (session === null) return { kind: "NotFound" };
    if (session.state === "Archived") return { kind: "Archived" };
    if (session.state === "Failed") return { kind: "Failed" };
    if (create.crewId !== undefined) {
      const crew = durableDb(this.ctx.storage, tenantSchema)
        .select({ crewId: crews.crewId })
        .from(crews)
        .where(eq(crews.crewId, create.crewId))
        .get();
      if (crew === undefined) return { kind: "CrewNotFound", crewId: create.crewId };
    }
    if (create.crewTags.length > 0) {
      const persona = this.sessionPersona(create.sessionId);
      if (persona === null) throw new Error(`session ${create.sessionId} has no persona`);
      if (!persona.tumpelMcp) {
        return { kind: "PersonaLacksTumpelMcp", personaId: persona.personaId, personaName: persona.name };
      }
    }
    this.records.insertSubscription({
      subscriptionId,
      sessionId: create.sessionId,
      crewId: create.crewId ?? null,
      state: "Active",
      cursorEventId: this.records.lastEventId(),
      activeSinceEventId: this.records.lastEventId(),
      expiresAt: create.expiresAt,
      createdAt: now,
      updatedAt: now,
      prompt,
      goal,
      promptId,
      details: {
        events: [
          ...new Set(create.events ?? subscriptionSettingsOf(durableDb(this.ctx.storage, tenantSchema)).events),
        ].sort(),
        crewTags: [...new Set(create.crewTags)].sort(),
        spineItem: create.spineItem,
        crewFailuresInARow: 0,
        deliveryFailuresInARow: 0,
        startRefusalsInARow: 0,
      },
    });
    this.noteExpiry(this.subscriptionRow(subscriptionId));
    return null;
  }

  protected pauseSubscription({
    tenantId,
    subscriptionId,
    message,
    now,
    caller,
  }: TenantInput<"pauseSubscription">): Paused {
    const row = this.records.subscription(subscriptionId);
    if (row === null) return { kind: "NotFound" };
    if (row.state === "Ended") return { kind: "Ended", subscription: toSubscription(tenantId, row) };
    const { sessionId } = row;
    this.records.transaction(() => {
      if (row.state === "Active") this.pause(row, { kind: "ByRequest", message }, now);
      if (caller.kind === "Turn" && caller.sessionId === sessionId)
        this.appendEvent({ event: "QuestionAsked", subscriptionId, sessionId, question: message }, now);
    });
    return { kind: "Changed", subscription: this.presentSubscription(tenantId, subscriptionId) };
  }

  protected resumeSubscription(tenantId: string, subscriptionId: string, now: number): Resumed {
    const row = this.records.subscription(subscriptionId);
    if (row === null) return { kind: "NotFound" };
    if (row.state === "Ended") return { kind: "Ended", subscription: toSubscription(tenantId, row) };
    if (row.state === "Paused") {
      if (row.details.crewTags.length > 0) {
        const persona = this.sessionPersona(row.sessionId);
        if (persona === null) throw new Error(`subscription ${subscriptionId} has no session ${row.sessionId}`);
        if (!persona.tumpelMcp) {
          return { kind: "PersonaLacksTumpelMcp", personaId: persona.personaId, personaName: persona.name };
        }
      }
      const oldest = this.oldestEventId();
      if (row.cursorEventId < oldest - 1) {
        return { kind: "CursorExpired", cursorEventId: row.cursorEventId, oldestEventId: oldest };
      }
      this.records.transaction(() => {
        this.records.updateSubscription(subscriptionId, {
          state: "Active",
          activeSinceEventId: this.records.lastEventId(),
          updatedAt: now,
          details: {
            pause: undefined,
            sessionFailure: undefined,
            crewFailuresInARow: 0,
            deliveryFailuresInARow: 0,
            startRefusalsInARow: 0,
          },
        });
        this.wake(subscriptionId);
      });
    }
    return { kind: "Changed", subscription: this.presentSubscription(tenantId, subscriptionId) };
  }

  protected completeSubscription(tenantId: string, subscriptionId: string, now: number): Completed {
    const row = this.records.subscription(subscriptionId);
    if (row === null) return { kind: "NotFound" };
    if (row.state === "Ended") return { kind: "Ended", subscription: toSubscription(tenantId, row) };
    this.records.transaction(() => this.end(row, "GoalMet", now));
    return { kind: "Changed", subscription: this.presentSubscription(tenantId, subscriptionId) };
  }

  protected deleteSubscription(subscriptionId: string, now: number): boolean {
    const row = this.records.subscription(subscriptionId);
    if (row === null) return false;
    this.records.transaction(() => {
      this.cancelDelivery(row, now);
      for (const { turnId } of this.deliveriesOf(row))
        this.records.updateTurn(turnId, { details: { subscription: undefined } });
      this.records.deleteSubscription(subscriptionId);
      if (row.promptId !== "") this.dropPrompts([this.planKey(row)]);
      this.cancelExpiry(row);
      this.lastActiveGone(row, now);
    });
    return true;
  }

  protected personaCrewSubscriptionIds(personaId: string): string[] {
    return this.records
      .openSubscriptions()
      .concat(this.openQueued())
      .filter(
        ({ sessionId, details }) =>
          details.crewTags.length > 0 && this.sessionPersona(sessionId)?.personaId === personaId,
      )
      .map(({ subscriptionId }) => subscriptionId);
  }

  protected expireSubscriptions(now: number): void {
    const due = durableDb(this.ctx.storage, tenantSchema)
      .select({ subscriptionId: subscriptionRecords.subscriptionId })
      .from(subscriptionRecords)
      .where(and(sql`${subscriptionRecords.state} != 'Ended'`, lte(epochMillis(subscriptionRecords.expiresAt), now)))
      .all();
    for (const { subscriptionId } of due)
      this.records.transaction(() => this.end(this.subscriptionRow(subscriptionId), "Expired", now));
  }

  protected expireSubscription(subscriptionId: string, now: number): void {
    const row = this.records.subscription(subscriptionId);
    if (row === null || row.state === "Ended") return;
    this.records.transaction(() => this.endExpired([row], now));
  }

  protected noteExpiries(): void {
    for (const row of [...this.records.openSubscriptions(), ...this.openQueued()]) this.noteExpiry(row);
  }

  protected sessionStored(before: SessionRecord | null, session: SessionRecord): void {
    for (const { work, at } of changedDues(before, session, Date.now())) this.clock.scheduleAt(work, at);
  }

  private noteExpiry({ subscriptionId, expiresAt }: SubscriptionRecord): void {
    this.clock.scheduleAt({ type: "SubscriptionDue", subscriptionId }, Date.parse(expiresAt));
  }

  private cancelExpiry({ subscriptionId }: SubscriptionRecord): void {
    this.clock.cancel({ type: "SubscriptionDue", subscriptionId });
  }

  private endExpired(open: SubscriptionRecord[], now: number): void {
    for (const row of open) if (Date.parse(row.expiresAt) <= now) this.end(row, "Expired", now);
  }

  private openQueued(sessionId?: string): SubscriptionRecord[] {
    return this.records.queuedSubscriptions(sessionId).filter(({ state }) => state !== "Ended");
  }

  protected activeSubscriptions(sessionId?: string): SubscriptionRecord[] {
    return this.records.openSubscriptions(sessionId).filter(({ state }) => state === "Active");
  }

  private subscribedSessions(): Set<string> {
    return new Set(this.activeSubscriptions().map(({ sessionId }) => sessionId));
  }

  protected crewTagsOf(sessionId: string): string[] {
    return this.activeSubscriptions(sessionId).flatMap(({ details }) => details.crewTags);
  }

  protected subscribed(sessionId: string): boolean {
    return this.activeSubscriptions(sessionId).length > 0;
  }

  protected awaitingSessions(): Set<string> {
    return new Set([...this.subscribedSessions(), ...wakingSessions(durableDb(this.ctx.storage, tenantSchema))]);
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
    const due = this.offersDue;
    this.offersDue = new Set();
    if (due === null || due.size > 0) await this.offerHeld(tenantId, due === null ? null : [...due]);
  }

  protected deliverTriggerRefusal(sessionId: string, eventId: number): void {
    this.records.addressEvent(eventId, sessionId);
    for (const { subscriptionId } of this.activeSubscriptions(sessionId)) this.wake(subscriptionId);
  }

  protected override appendEvent(event: NewTenantEvent, now: number): number {
    const eventId = super.appendEvent(event, now);
    this.callListeners(eventId, event);
    if (!("sessionId" in event) || event.sessionId === undefined) return eventId;
    if (event.event === "SessionFailed") {
      for (const row of this.records.openSubscriptions(event.sessionId)) this.end(row, event.event, now);
    }
    this.matchCrew(event, event.sessionId, now);
    if (event.event === "SessionIdle") this.matchOwnIdle(eventId, event);
    if (event.event === "TurnJudged")
      for (const { subscriptionId } of this.activeSubscriptions(event.foremanSessionId)) this.wake(subscriptionId);
    return eventId;
  }

  protected abstract callListeners(eventId: number, event: NewTenantEvent): void;

  protected goingOn(): Set<string> {
    return wakingSessions(durableDb(this.ctx.storage, tenantSchema));
  }

  private wakesItself(session: SessionRecord, waking: ReadonlySet<string>): boolean {
    const { sessionId, details } = session;
    return (
      details.resend !== undefined ||
      waking.has(sessionId) ||
      this.records.openTurns(session).some(inFlight) ||
      this.line.of(sessionId).length > 0 ||
      this.activeSubscriptions(sessionId).some(({ subscriptionId }) => this.work.wakes(subscriptionId))
    );
  }

  private crewGoesOn(subscription: SubscriptionRecord, waking: ReadonlySet<string>): boolean {
    const subscribed = this.subscribedSessions();
    return (
      this.queuedTags().some((tags) => carriesTags(subscription, tags)) ||
      this.records
        .openSessions()
        .some(
          (session) =>
            this.hearsOf(subscription, session.sessionId, session.details.tags, subscribed) &&
            this.goesOn(session, waking),
        )
    );
  }

  private goesOn(session: SessionRecord, waking: ReadonlySet<string>): boolean {
    return (
      this.wakesItself(session, waking) ||
      this.activeSubscriptions(session.sessionId).some((subscription) => this.crewGoesOn(subscription, waking))
    );
  }

  protected atRest(sessionId: string, waking = this.goingOn()): boolean {
    const session = this.records.presentSession(sessionId);
    return session.state !== "Failed" && !this.goesOn(session, waking);
  }

  protected override settleRest(sessionIds: string[]): void {
    const waking = this.goingOn();
    const subscribed = this.subscribedSessions();
    const crewFirst = sessionIds
      .flatMap((sessionId) => this.records.session(sessionId) ?? [])
      .sort(
        (a, b) =>
          Number(subscribed.has(a.sessionId)) - Number(subscribed.has(b.sessionId)) || b.createdAt - a.createdAt,
      );
    for (const { sessionId } of crewFirst) {
      if (!this.atRest(sessionId, waking)) continue;
      const { lastTurnId } = this.records.presentSession(sessionId);
      this.appendEvent({ event: "SessionAtRest", sessionId, turnId: lastTurnId }, Date.now());
    }
  }

  private hearsOf(
    subscription: SubscriptionRecord,
    sessionId: string,
    tags: readonly string[],
    subscribed: ReadonlySet<string>,
  ): boolean {
    if (sessionId === subscription.sessionId) return false;
    if (!subscribed.has(sessionId)) return carriesTags(subscription, tags);
    return this.records.session(sessionId)?.details.origin?.sessionId === subscription.sessionId;
  }

  private reaches(
    subscription: SubscriptionRecord,
    { eventId, payload, sessionId, tags = [] }: StoredEvent,
    active: readonly SubscriptionRecord[],
  ): boolean {
    const subscribed = new Set(
      active.filter(({ activeSinceEventId }) => activeSinceEventId < eventId).map(({ sessionId }) => sessionId),
    );
    const { events, roomSignalEventId, idleSignalEventId } = subscription.details;
    const name = String(payload.event);
    if (name === "TriggerStartRefused" && sessionId === subscription.sessionId) return true;
    if (ALWAYS_DELIVERED.includes(name))
      return typeof payload.sessionId === "string" && this.hearsOf(subscription, payload.sessionId, tags, subscribed);
    if (name === "TurnJudged") return verdictWakes(subscription, payload, tags);
    if (!events.includes(name)) return false;
    if (name === "StartRefused") return refusalReaches(subscription, payload, subscribed);
    if (name === "CapacityAvailable") return roomSignalEventId === eventId;
    if (name === "SessionIdle" && idleSignalEventId === eventId) return true;
    return sessionId !== undefined && inCrew(subscription, { name, sessionId, tags }, subscribed);
  }

  private matchOwnIdle(
    eventId: number,
    { sessionId, turnId }: Extract<NewTenantEvent, { event: "SessionIdle" }>,
  ): void {
    const listening = this.activeSubscriptions(sessionId).filter(({ details }) =>
      details.events.includes("SessionIdle"),
    );
    if (listening.length === 0) return;
    const turn = this.records.presentTurn(turnId);
    const outOfPlan =
      turn.details.failure?.reason === "PlanLimitReached" && turn.details.subscription?.composed === true;
    const scheduled = wakingSessions(durableDb(this.ctx.storage, tenantSchema));
    if (outOfPlan || this.wakesItself(this.records.presentSession(sessionId), scheduled)) return;
    const waking = this.goingOn();
    const woken = this.withFolded(turn).map(({ details }) => details.idleWakeSubscriptionId);
    for (const subscription of listening) {
      const { subscriptionId } = subscription;
      if (woken.includes(subscriptionId) || this.crewGoesOn(subscription, waking)) continue;
      this.records.updateSubscription(subscriptionId, { details: { idleSignalEventId: eventId } });
      this.wake(subscriptionId);
    }
  }

  protected override releaseRoom(hostId: string, code: ReleaseCode): void {
    this.refusedTurns.delete(hostId);
    const { kv } = this.ctx.storage;
    const key = `${RELEASED}${hostId}`;
    if (kv.get(key) === undefined && this.records.hasRoomWait()) kv.put<ReleaseCode>(key, code);
  }

  protected async hostAdmissionRaised(tenantId: string, hostId: string): Promise<void> {
    this.releaseRoom(hostId, "PoolExhausted");
    await this.releaseRooms(tenantId);
    await this.roomAvailable(tenantId, hostId);
  }

  protected async releaseRooms(tenantId: string): Promise<void> {
    const { kv } = this.ctx.storage;
    const released = [...kv.list<ReleaseCode>({ prefix: RELEASED })];
    if (released.length === 0) return;
    const hosts = this.roomWaits().some(({ roomWait }) => roomWait.sized) ? await this.hostRecords(tenantId) : [];
    const now = Date.now();
    this.records.transaction(() => {
      for (const [key, code] of released)
        if (kv.delete(key)) this.releaseHost(tenantId, hosts, key.slice(RELEASED.length), code, now);
    });
  }

  private roomWaits() {
    return this.records
      .openSubscriptions()
      .flatMap(({ subscriptionId, sessionId, details: { roomWait } }) =>
        roomWait === undefined ? [] : [{ subscriptionId, sessionId, roomWait }],
      );
  }

  private releaseHost(tenantId: string, hosts: HostRecord[], hostId: string, code: ReleaseCode, now: number): void {
    const waits = this.roomWaits();
    const sized = waits.some(({ roomWait }) => roomWait.sized);
    const host = hosts.find((each) => each.hostId === hostId);
    const heard = this.hostHeadroom(hostId);
    const steady = sized && heard !== undefined && !this.becamePresent(heard) && pressureOn(heard) === null;
    const open = sized && host !== undefined && host.placement !== "Paused" ? host : null;
    const usage = open === null ? undefined : this.listHostUsage(tenantId).find((each) => each.hostId === hostId);
    const victims = open === null ? [] : this.heldBoxes().filter((box) => box.evictable && box.hostId === open.hostId);
    const fitting = waits.filter(
      ({ sessionId, roomWait }) =>
        !roomWait.sized ||
        (steady && roomWait.hostIds.includes(hostId)) ||
        (open !== null &&
          roomWait.sizes.some(
            ({ architecture, boxMemoryMib, boxDiskMib }) =>
              carries(open, { architectures: [architecture] }) &&
              "evict" in
                placeOn(
                  usage,
                  open,
                  { boxMemoryMib, boxDiskMib },
                  victims.filter((box) => box.sessionId !== sessionId),
                ),
          )),
    );
    if (fitting.length === 0) return;
    const eventId = this.appendEvent({ event: "CapacityAvailable", hostId, code }, now);
    for (const { subscriptionId } of fitting) {
      this.records.updateSubscription(subscriptionId, { details: { roomSignalEventId: eventId, roomWait: undefined } });
      this.wake(subscriptionId);
    }
  }

  protected recordRefused(
    event: Extract<NewTenantEvent, { event: "StartRefused" }>,
    launch: Launch | null,
    now: number,
    take?: () => boolean,
  ): void {
    this.records.transaction(() => {
      if (take !== undefined && !take()) return;
      this.appendEvent(event, now);
      this.routeRefusal(event, launch, now);
    });
  }

  private routeRefusal(
    event: Extract<NewTenantEvent, { event: "StartRefused" }>,
    launch: Launch | null,
    now: number,
  ): void {
    const { code } = event.refusal;
    const room =
      event.operation === "Send" &&
      (code === "PoolExhausted" || code === "NoHostAvailable" || code === "HostDegraded" || code === "HostOffline");
    if (room && launch === null) throw new Error(`a ${code} refusal reached routing without the launch it refused`);
    const subscribed = this.subscribedSessions();
    const reached = this.records
      .openSubscriptions()
      .filter((subscription) => refusalReaches(subscription, event, subscribed));
    for (const subscription of reached) {
      const { subscriptionId, state, cursorEventId, details } = subscription;
      if (room && launch !== null && details.events.includes("CapacityAvailable")) {
        const { roomSignalEventId = 0 } = details;
        const consumed = details.roomWait === undefined && roomSignalEventId <= cursorEventId;
        this.records.updateSubscription(subscriptionId, {
          details: {
            roomWait: withRoomWait(subscription, launch),
            ...(consumed ? { roomSignalEventId: undefined } : {}),
          },
        });
      }
      if (state !== "Active" || this.countStartRefusal(subscriptionId, now)) continue;
      if (details.events.includes("StartRefused")) this.wake(subscriptionId);
    }
  }

  private deliveriesOf({ sessionId, subscriptionId }: SubscriptionRecord): TurnRecord[] {
    const session = this.records.session(sessionId);
    if (session === null) return [];
    return this.records
      .openTurns(session)
      .filter(inFlight)
      .flatMap((turn) => this.withFolded(turn))
      .filter(({ details }) => details.subscription?.subscriptionId === subscriptionId);
  }

  protected override promptSource(turnId: string): string {
    const { subscription } = this.records.presentTurn(turnId).details;
    if (subscription === undefined) return super.promptSource(turnId);
    return eventsOf(subscription.subscriptionId);
  }

  protected override resends(turn: TurnRow): boolean {
    return this.records.presentTurn(turn.turn_id).details.subscription !== undefined || super.resends(turn);
  }

  protected sentTogether(turn: TurnRecord): TurnRecord[] {
    return this.withFolded(turn).filter(({ sessionId, turnId, details }) => {
      const isNotice = turnId !== turn.turnId && noticeOf(this.records, sessionId, turnId) !== undefined;
      return details.subscription === undefined && !isNotice;
    });
  }

  protected async textTogether(turn: TurnRecord): Promise<PromptText> {
    const read = this.sentTogether(turn).map(async (each): Promise<PromptFragment> => {
      const { prompt, goal = null } = await this.textOf(each);
      return { turnId: each.turnId, source: this.promptSource(each.turnId), prompt, goal };
    });
    const [first, ...rest] = await Promise.all(read);
    if (first === undefined) throw new Error(`turn ${turn.turnId} is sent again without a prompt`);
    const [head, goal] =
      first.turnId === turn.turnId ? [first, first.goal ?? undefined] : [{ ...first, prompt: withGoal(first) }];
    const next = (): FoldCandidate | null => {
      const fragment = rest.shift();
      return fragment === undefined ? null : { fragment, accept: () => undefined };
    };
    return { prompt: foldPrompts(head, next, (prompt) => prompt, Infinity), goal };
  }

  protected deliverAgain(turn: TurnRecord): boolean {
    const { subscription } = turn.details;
    if (subscription === undefined || this.sentTogether(turn).length > 0) return false;
    this.records.transaction(() => {
      if (takeResend(this.records, turn)) this.wake(subscription.subscriptionId);
    });
    return true;
  }

  protected override survivesArchive(turnId: string): boolean {
    return this.withFolded(this.records.presentTurn(turnId)).some(({ details }) => details.subscription !== undefined);
  }

  protected override offeredPrompt(harness: string, turn: TurnRow, texts: Texts): OfferedPrompt {
    const { prompt, details } = this.records.presentTurn(turn.turn_id);
    const delivery = details.subscription;
    if (delivery === undefined) return super.offeredPrompt(harness, turn, texts);
    if (delivery.composed) return { kind: "Composed", prompt: prompt || turn.prompt };
    const row = this.subscriptionRow(delivery.subscriptionId);
    const batch = this.batch(row, texts, turn.turn_id);
    if (batch.kind === "Malformed") {
      if (row.state === "Active") this.pause(row, { kind: "DeliveryFailed", turnId: turn.turn_id }, Date.now());
      return { kind: "Uncomposable", cause: batch.cause };
    }
    this.commitBatch(turn.turn_id, row, batch);
    return { kind: "Composed", prompt: batch.prompt };
  }

  protected override fragmentPrompt(turn: TurnRow, texts: Texts): FragmentPrompt {
    const { prompt, details } = this.records.presentTurn(turn.turn_id);
    const delivery = details.subscription;
    if (delivery === undefined) return super.fragmentPrompt(turn, texts);
    if (delivery.composed) return { kind: "Composed", prompt: prompt || turn.prompt };
    return this.deliveryFragment(delivery.subscriptionId, turn.turn_id, texts);
  }

  protected override waitingText(connectorIds: string[], lined: Lined, texts: Texts) {
    const { sender, turnId } = lined;
    if (sender.kind !== "Subscription") return super.waitingText(connectorIds, lined, texts);
    const batch = this.batch(this.subscriptionRow(sender.subscriptionId), texts, turnId);
    return batch.kind === "Malformed" ? { prompt: lined.prompt } : batch;
  }

  protected override lineFragment(lined: Lined, texts: Texts): FragmentPrompt & { source: string } {
    const { sender, turnId } = lined;
    if (sender.kind !== "Subscription") return super.lineFragment(lined, texts);
    const fragment = this.deliveryFragment(sender.subscriptionId, turnId, texts);
    return { ...fragment, source: eventsOf(sender.subscriptionId) };
  }

  private deliveryFragment(subscriptionId: string, turnId: string, texts: Texts): FragmentPrompt {
    const row = this.subscriptionRow(subscriptionId);
    const batch = this.batch(row, texts, turnId);
    if (batch.kind === "Malformed") return { kind: "Uncomposable" };
    return { kind: "Composed", prompt: batch.prompt, commit: () => this.commitBatch(turnId, row, batch) };
  }

  private batch(
    row: SubscriptionRecord,
    texts: Texts,
    turnId: string,
  ): SavedBatch | { kind: "Malformed"; cause: string } {
    const written = texts.get(turnId);
    if (written?.lastEventId !== undefined)
      return { kind: "Saved", prompt: written.prompt, lastEventId: written.lastEventId, events: written.events };
    const tenantId = this.ctx.id.name;
    if (tenantId === undefined) throw new Error("the tenant Durable Object composes a delivery turn but has no name");
    const { failedDeliveryTurnId } = row.details;
    const { prompt, goal = "" } = texts.get(failedDeliveryTurnId ?? row.subscriptionId) ?? {};
    if (prompt === undefined)
      throw new Error(`subscription ${row.subscriptionId} composes a delivery before its texts were read`);
    if (failedDeliveryTurnId !== undefined) {
      const failed = this.records.presentTurn(failedDeliveryTurnId);
      const { subscription } = failed.details;
      if (subscription === undefined) throw new Error(`turn ${failedDeliveryTurnId} holds no events to resend`);
      const events = deliveredEventsOf(failed.deliveredEvents);
      return { kind: "Saved", prompt, lastEventId: subscription.lastEventId, events };
    }
    const active = this.activeSubscriptions();
    const events: StoredEvent[] = [];
    for (const event of this.records.eventsAfter(row.cursorEventId, listened(row))) {
      if (this.reaches(row, event, active)) events.push(event);
      if (events.length === DELIVERY_BATCH) break;
    }
    const plan = subscriptionPrompt(prompt, goal);
    const batch: DeliveryBatch | null = deliveryPrompt(plan, tenantId, events);
    if (batch?.kind === "Malformed") return batch;
    return {
      kind: "Saved",
      prompt: batch?.prompt ?? plan,
      lastEventId: batch?.lastEventId ?? row.cursorEventId,
      events: batch?.events ?? [],
    };
  }

  private commitBatch(turnId: string, { subscriptionId, details }: SubscriptionRecord, batch: SavedBatch): void {
    const { failedDeliveryTurnId, idleSignalEventId } = details;
    const idleWake = idleSignalEventId === undefined ? undefined : subscriptionId;
    const failed = failedDeliveryTurnId === undefined ? null : this.records.presentTurn(failedDeliveryTurnId);
    const inFile = this.records.presentTurn(turnId).prompt === "";
    this.records.updateTurn(turnId, {
      prompt: inFile ? "" : batch.prompt,
      deliveredEvents: toDeliveredEvents(batch.events),
      details: {
        subscription: { subscriptionId, composed: true, lastEventId: batch.lastEventId },
        idleWakeSubscriptionId:
          this.records.presentTurn(turnId).details.idleWakeSubscriptionId ??
          failed?.details.idleWakeSubscriptionId ??
          idleWake,
      },
    });
    this.records.updateSubscription(subscriptionId, { details: { failedDeliveryTurnId: undefined } });
  }

  private subscriptionRow(subscriptionId: string): SubscriptionRecord {
    const row = this.records.subscription(subscriptionId);
    if (row === null) throw new Error(`subscription ${subscriptionId} has no row`);
    return row;
  }

  private presentSubscription(tenantId: string, subscriptionId: string): Subscription {
    return {
      ...toSubscription(tenantId, this.subscriptionRow(subscriptionId)),
      report: this.reportOf(subscriptionId),
    };
  }

  protected override retireSession(sessionId: string, by: "Stop" | "Archive"): void {
    super.retireSession(sessionId, by);
    if (by !== "Archive") return;
    const now = Date.now();
    for (const row of this.records.openSubscriptions(sessionId)) this.end(row, "SessionArchived", now);
  }

  protected override startPlaced(sessionId: string, subscriptions: SubscriptionRecord[], now: number): void {
    if (subscriptions.length === 0) return;
    const activeSinceEventId = this.records.lastEventId();
    for (const subscription of subscriptions) {
      this.records.insertSubscription({ ...subscription, activeSinceEventId });
      this.noteExpiry(subscription);
    }
    this.endExpired(this.records.openSubscriptions(sessionId), now);
    const oldest = this.oldestEventId();
    for (const row of this.activeSubscriptions(sessionId))
      if (row.cursorEventId < oldest - 1) this.pause(row, { kind: "ByRequest", message: EVENTS_LOST }, now);
      else this.wake(row.subscriptionId);
  }

  protected override startEnded(sessionId: string, reason: "SessionArchived" | "SessionFailed", now: number): void {
    for (const row of this.openQueued(sessionId)) this.end(row, reason, now);
  }

  private lastActiveGone(row: SubscriptionRecord, now: number): void {
    if (row.state !== "Active") return;
    this.restartStoppedTimer(row.sessionId, now);
    if (this.crewGoesOn(row, this.goingOn())) this.records.mayRest(row.sessionId);
  }

  private oldestEventId(): number {
    return this.records.oldestEventId() ?? this.records.lastEventId() + 1;
  }

  private wake(subscriptionId: string): void {
    if (this.hasDelivery(this.subscriptionRow(subscriptionId)))
      this.work.add(`${subscriptionId}/${this.records.lastEventId()}`, { type: "WakeSubscription", subscriptionId });
  }

  protected async wakeQueued(tenantId: string, subscriptionId: string, now: number): Promise<void> {
    const row = this.records.subscription(subscriptionId);
    if (row === null || !this.hasDelivery(row)) return;
    const session = toSessionRow(this.records.presentSession(row.sessionId));
    const { prompt } = await this.planOf(row);
    const line = await this.lineOf(tenantId, session, session);
    if (line === null) {
      this.records.transaction(() => this.deliverIfDue(subscriptionId, prompt, now));
      return;
    }
    const sender = { kind: "Subscription" as const, subscriptionId };
    const sent = await this.sendToLine(tenantId, line, session, { prompt }, sender, now, () => {
      const current = this.records.subscription(subscriptionId);
      return current !== null && this.hasDelivery(current) ? null : { kind: "NotFound" };
    });
    if (sent.kind === "Unplaced") this.records.transaction(() => this.deliverIfDue(subscriptionId, prompt, now));
  }

  private hasDelivery(row: SubscriptionRecord): boolean {
    if (row.state !== "Active" || this.records.session(row.sessionId) === null || this.deliveriesOf(row).length > 0)
      return false;
    if (this.linedDeliveries(row).length > 0) return false;
    if (row.details.failedDeliveryTurnId !== undefined) return true;
    const active = this.activeSubscriptions();
    return this.records.hasEventAfter(row.cursorEventId, listened(row), (event) => this.reaches(row, event, active));
  }

  private deliverIfDue(subscriptionId: string, prompt: string, now: number): void {
    const row = this.subscriptionRow(subscriptionId);
    if (!this.hasDelivery(row)) return;
    const session = this.records.presentSession(row.sessionId);
    this.newTurn(session, session.hostId, session.boxId, { prompt }, now, {
      kind: "Subscription",
      subscriptionId,
    });
    this.offersDue?.add(row.sessionId);
  }

  private linedDeliveries({ sessionId, subscriptionId }: SubscriptionRecord): LineTurn[] {
    return this.line
      .of(sessionId)
      .filter(({ sender }) => sender.kind === "Subscription" && sender.subscriptionId === subscriptionId);
  }

  private cancelDelivery(row: SubscriptionRecord, now: number): void {
    const detail =
      "the subscription that queued this turn was paused, completed, ended or deleted, so the turn never ran";
    const lined = this.linedDeliveries(row).map((turn) => ({ ...turn, sender: { kind: "ControlPlane" as const } }));
    this.endLine(lined, "Cancelled", detail, now);
    const resend = this.records.session(row.sessionId)?.details.resend;
    const resent = resend === undefined ? null : this.records.presentTurn(resend.turnId);
    if (resent?.details.subscription?.subscriptionId === row.subscriptionId && this.sentTogether(resent).length === 0)
      takeResend(this.records, resent);
    for (const { turnId, phase } of this.deliveriesOf(row)) {
      if (phase !== "Waiting") continue;
      this.records.updateTurn(turnId, { details: { subscription: undefined } });
      this.cancelWaiting(row.sessionId, turnId, "Cancelled", detail, now);
    }
  }

  private pause(row: SubscriptionRecord, reason: PauseReason, now: number): void {
    const { subscriptionId, sessionId } = row;
    this.cancelDelivery(row, now);
    this.records.updateSubscription(subscriptionId, {
      state: "Paused",
      updatedAt: now,
      details: { pause: { reason, pausedAt: iso(now) }, sessionFailure: undefined },
    });
    this.lastActiveGone(row, now);
    this.appendEvent({ event: "SubscriptionPaused", subscriptionId, sessionId, reason }, now);
  }

  private end(row: SubscriptionRecord, reason: EndReason, now: number): void {
    const { subscriptionId, sessionId } = row;
    this.cancelDelivery(row, now);
    this.records.updateSubscription(subscriptionId, {
      state: "Ended",
      updatedAt: now,
      details: {
        end: { reason, endedAt: iso(now) },
        pause: undefined,
        sessionFailure: undefined,
        roomWait: undefined,
        roomSignalEventId: undefined,
        idleSignalEventId: undefined,
        failedDeliveryTurnId: undefined,
      },
    });
    this.cancelExpiry(row);
    this.lastActiveGone(row, now);
    this.appendEvent({ event: "SubscriptionEnded", subscriptionId, sessionId, reason }, now);
  }

  protected override turnSettled(settled: TurnSettled, now: number): void {
    super.turnSettled(settled, now);
    for (const { subscriptionId } of this.activeSubscriptions(settled.sessionId))
      this.sessionTurnSettled(settled, this.subscriptionRow(subscriptionId), now);
    const turn = this.records.turn(settled.turnId);
    if (turn === null) return;
    for (const { turnId, details } of this.withFolded(turn))
      if (details.subscription !== undefined) this.deliverySettled(settled, turnId, details.subscription, now);
    if (settled.kind === "Completed") this.records.mayRest(settled.sessionId);
    if (holdsDelivery(settled)) return;
    for (const { subscriptionId, details } of this.activeSubscriptions(settled.sessionId))
      if (details.failedDeliveryTurnId !== undefined && this.lackedCapacity(details.failedDeliveryTurnId))
        this.wake(subscriptionId);
  }

  private lackedCapacity(turnId: string): boolean {
    const { foldedInto = turnId } = this.records.presentTurn(turnId).details;
    const { failure } = this.records.presentTurn(foldedInto).details;
    return failure !== undefined && capacityFailure(failure.reason);
  }

  private sessionTurnSettled(settled: TurnSettled, row: SubscriptionRecord, now: number): void {
    const { subscriptionId } = row;
    if (settled.kind === "Failed" && settled.reason === "CreditExhausted") {
      this.pause(row, { kind: "CreditExhausted", turnId: settled.turnId }, now);
      return;
    }
    if (settled.kind === "Completed" || !settled.advancesStreak) {
      this.records.updateSubscription(subscriptionId, { details: { sessionFailure: undefined } });
      return;
    }
    const { reason, turnId, detail } = settled;
    const previous = row.details.sessionFailure;
    const failureCount = previous?.reason === reason ? previous.failureCount + 1 : 1;
    if (failureCount >= REPEATED_NON_TRANSIENT_FAILURE_LIMIT) {
      this.pause(row, { kind: "ByRequest", message: nonTransientPauseMessage(reason, turnId, detail) }, now);
      return;
    }
    this.records.updateSubscription(subscriptionId, {
      details: { sessionFailure: { reason, failureCount, updatedAt: now } },
    });
  }

  private deliverySettled(settled: TurnSettled, turnId: string, delivery: Delivery, now: number): void {
    const { subscriptionId, composed, lastEventId } = delivery;
    const { cursorEventId, details } = this.subscriptionRow(subscriptionId);
    if (settled.kind === "Failed") {
      if (composed) this.records.updateSubscription(subscriptionId, { details: { failedDeliveryTurnId: turnId } });
      if (holdsDelivery(settled)) return;
      this.records.updateSubscription(subscriptionId, {
        updatedAt: now,
        details: { deliveryFailuresInARow: details.deliveryFailuresInARow + 1 },
      });
    } else {
      const unread = (eventId: number | undefined) =>
        eventId === undefined || eventId <= lastEventId ? undefined : eventId;
      this.records.updateSubscription(subscriptionId, {
        cursorEventId: Math.max(cursorEventId, lastEventId),
        updatedAt: now,
        details: {
          deliveryFailuresInARow: 0,
          roomSignalEventId: unread(details.roomSignalEventId),
          idleSignalEventId: unread(details.idleSignalEventId),
        },
      });
    }
    const row = this.subscriptionRow(subscriptionId);
    if (row.state !== "Active") return;
    if (row.details.deliveryFailuresInARow >= DELIVERY_FAILURE_LIMIT) {
      this.pause(row, { kind: "DeliveryFailed", turnId: settled.turnId }, now);
      return;
    }
    this.wake(subscriptionId);
  }

  private matchCrew(event: NewTenantEvent, sessionId: string, now: number): void {
    const active = this.activeSubscriptions();
    const subscribed = new Set(active.map(({ sessionId }) => sessionId));
    const tags = this.eventTags(sessionId);
    const failed = (event.event === "TurnFailed" && !capacityFailure(event.reason)) || event.event === "SessionFailed";
    const always = ALWAYS_DELIVERED.includes(event.event);
    for (const subscription of active) {
      const { subscriptionId, details } = subscription;
      const ofCrew = inCrew(subscription, { name: event.event, sessionId, tags }, subscribed);
      if (ofCrew && (event.event === "TurnCompleted" || failed))
        this.records.updateSubscription(subscriptionId, {
          updatedAt: now,
          details: { crewFailuresInARow: failed ? details.crewFailuresInARow + 1 : 0 },
        });
      const wakes = always
        ? this.hearsOf(subscription, sessionId, tags, subscribed)
        : ofCrew && details.events.includes(event.event);
      if (wakes) this.wake(subscriptionId);
    }
  }

  private countStartRefusal(subscriptionId: string, now: number): boolean {
    const { startRefusalsInARow } = this.subscriptionRow(subscriptionId).details;
    const row = this.records.updateSubscription(subscriptionId, {
      updatedAt: now,
      details: { startRefusalsInARow: startRefusalsInARow + 1 },
    });
    if (row.details.startRefusalsInARow < START_REFUSAL_LIMIT) return false;
    this.pause(row, { kind: "StartsRefused" }, now);
    return true;
  }
}
