import {
  type ScheduleLastRunSchema,
  type ScheduleStateSchema,
  SessionViewSchema,
  type TriggerCreateSchema,
  type TriggerFiredInputSchema,
  type TriggerFiredResultSchema,
  type TriggerPatchSchema,
  type TriggerSchema,
  TriggerStartRefusalSchema,
  TriggerSummarySchema,
  type UpdateTriggerResultSchema,
} from "@tumpel/schemas";
import { and, count, eq, lte, type SQL, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/sqlite-core";
import type { z } from "zod";
import { boundedTo } from "./bounded-detail.ts";
import type { ConfigTrigger, ConfigWrite } from "./configs.ts";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { inJsonList } from "./db/values.ts";
import type { HarnessCatalogEntry } from "./harness-catalog.ts";
import type { Outcome } from "./hosts.ts";
import { type Refused, refuse } from "./http.ts";
import { newId } from "./id.ts";
import type { LimitsProfile } from "./limits.ts";
import { absentKey, keyset, NAMED_ORDER, orderedBy, PAGE_LIMIT, pageOf, searched } from "./paging.ts";
import { SettingsUnreadError, UNNAMED_MODEL } from "./persona-model.ts";
import { promptKey, readPrompt, type StoredPrompt, shownText } from "./prompts.ts";
import { forgetRefusedWakes, wakeAccepted } from "./refused-wakes.ts";
import { placed, sendFailure, sessionNotFound } from "./sessions.ts";
import { apiOriginOf } from "./settings.ts";
import { epochMillis } from "./tenant-alarm.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import { type Ring, tryAgainLater } from "./tenant-due.ts";
import type { NewTenantEvent } from "./tenant-events.ts";
import type { SessionRecord } from "./tenant-records.ts";
import { nextScheduleDue, type ScheduleWhen } from "./tenant-schedules.ts";
import type { Claim, NewSession, TurnSettled } from "./tenant-sessions.ts";
import { TenantWebhooks } from "./tenant-webhooks.ts";
import { type ConditionRow, conditionRows, conditionsOf } from "./trigger-match.ts";
import { REPEATED_NON_TRANSIENT_FAILURE_LIMIT, triggerFailureRefusal } from "./turn-failures.ts";
import {
  insertWakeSchedule,
  insertWakeTrigger,
  type StoredTrigger,
  StoredTriggerSchema,
  triggerOfSchedule,
  triggerOfWake,
  updateWakeSchedule,
  type WakeSchedule,
  type WakeTrigger,
  WakeTriggerDetailsSchema,
  wakeSchedule,
  wakesSession,
  wakeTrigger,
} from "./wake-records.ts";
import { wakeSignals } from "./wake-signals.ts";

export type Trigger = z.infer<typeof TriggerSchema>;
export type TriggerRouteDelta =
  | { kind: "Project"; trigger: Trigger }
  | { kind: "Drop"; triggerId: string; updatedAt?: number }
  | null;
type TriggerCreate = z.infer<typeof TriggerCreateSchema>;
type TriggerPatch = z.infer<typeof TriggerPatchSchema>;
type TriggerFired = z.infer<typeof TriggerFiredInputSchema>;
type TriggerStartRefusal = z.infer<typeof TriggerStartRefusalSchema>;
type Created = TenantResult<"createTrigger">["created"];
type Updated = z.infer<typeof UpdateTriggerResultSchema>["updated"];
type Fired = z.infer<typeof TriggerFiredResultSchema>["fired"];
type Origin = { kind: "Trigger"; triggerId: string; deliveryId: string };

type WakeSet = TenantResult<"setWakeTriggers">["set"];
type WakeDraft = TenantInput<"setWakeTriggers">["triggers"][number];

type SessionView = z.infer<typeof SessionViewSchema>;

const SESSION_VIEW_LIMIT = 20;

const pageWith = <Item>(items: Item[] | null, nextCursor: string | null) => ({ items: items ?? [], nextCursor });

const summaryOf = ({ prompt: _prompt, promptFile: _promptFile, ...summary }: StoredTrigger, lastRunAt: number | null) =>
  TriggerSummarySchema.parse({ ...summary, lastRunAt: lastRunAt ?? undefined });

const wakeOf = (
  held: Pick<WakeTrigger, "sessionId" | "wakeName" | "name">,
  source: WakeDraft["source"],
  shared: Pick<WakeTrigger["details"], "prompt" | "principalId" | "personaId" | "model" | "armedBySessionId">,
  now: number,
): Omit<WakeTrigger, "triggerId"> => ({
  ...held,
  source: source.kind,
  event: source.event,
  createdAt: now,
  updatedAt: now,
  details: {
    ...shared,
    conditions: conditionRows(source.conditions),
    ...(source.kind === "Connector" ? { connectorId: source.connectorId, repository: source.repository } : {}),
  },
});

const contentOf = ({ name, source, event, details }: WakeTrigger): string => {
  const { promptId: _promptId, ...content } = WakeTriggerDetailsSchema.parse(details);
  return JSON.stringify([name, source, event, content]);
};

const repeatedOf = (present: WakeTrigger[], wake: WakeTrigger): WakeTrigger | undefined =>
  present.find((stored) => contentOf(stored) === contentOf(wake));

type ConfigText = StoredPrompt & { triggerId: string };
export type ConfigTexts = ReadonlyMap<ConfigWrite, ConfigText>;

type PlacedRefusal = { kind: "ConnectorNotAttached"; place: number } | Extract<WakeSet, { kind: "LimitReached" }>;

const endedState = ({ state }: SessionRecord): { kind: "Archived" | "Failed" } | null =>
  state === "Archived" || state === "Failed" ? { kind: state } : null;

const roomOf = ({ held, hard }: { held: number; hard: number }): number => Math.max(hard - held, 0);

const refusalOf = ({ problem }: Refused): TriggerStartRefusal => {
  const detail = `${problem.detail}. ${problem.fix}`;
  return { code: problem.code, detail: boundedTo(TriggerStartRefusalSchema.shape.detail.maxLength, detail) };
};

const settingsUnread = (personaId: string, error: SettingsUnreadError): Refused =>
  refuse(503, {
    code: "StorageFailed",
    title: "Persona settings unreadable",
    detail: `the control plane could not read the harness settings file of persona ${personaId}: ${error.message}`,
    fix: "Save that file in the persona again, or name a model on the trigger",
  });

type GitHubSource = Extract<TriggerCreate["source"], { kind: "GitHub" }>;
type ConnectorSource = Extract<TriggerCreate["source"], { kind: "Connector" }>;
type ScheduleSource = Extract<TriggerCreate["source"], { kind: "Schedule" }>;
type StoredSchedule = Extract<Trigger["source"], { kind: "Schedule" }>;
type PreviousSource = { kind: "GitHub" | "Connector" } | StoredSchedule;
type ScheduleState = z.infer<typeof ScheduleStateSchema>;
type ScheduleLastRun = z.infer<typeof ScheduleLastRunSchema>;

type ScheduleFailure = NonNullable<WakeSchedule["details"]["failure"]>;

const selectTriggerRows = (db: DurableDb<typeof tenantSchema>, triggerId: string | undefined) => {
  const {
    triggerAtSchedules,
    triggerConnectorEvents,
    triggerCronSchedules,
    triggerGithubEvents,
    triggerScheduleDues,
    triggerScheduleLastRuns,
    triggerSchedulePauses,
    triggerStartRepositories,
    triggers,
  } = tenantSchema;
  return db
    .select({
      triggerId: triggers.triggerId,
      name: triggers.name,
      source: triggers.source,
      event: triggerGithubEvents.event,
      connectorId: triggerConnectorEvents.connectorId,
      connectorEvent: triggerConnectorEvents.event,
      cronExpression: triggerCronSchedules.expression,
      cronTimeZone: triggerCronSchedules.timeZone,
      at: triggerAtSchedules.at,
      repository: triggerStartRepositories.repository,
      dueAt: triggerScheduleDues.dueAt,
      pausedAt: triggerSchedulePauses.pausedAt,
      lastRunDueAt: triggerScheduleLastRuns.dueAt,
      lastRunFiredAt: triggerScheduleLastRuns.firedAt,
      personaId: triggers.personaId,
      model: triggers.model,
      modelNamed: triggers.modelNamed,
      prompt: triggers.prompt,
      promptId: triggers.promptId,
      principalId: triggers.principalId,
      createdAt: triggers.createdAt,
      updatedAt: triggers.updatedAt,
    })
    .from(triggers)
    .leftJoin(triggerGithubEvents, eq(triggerGithubEvents.triggerId, triggers.triggerId))
    .leftJoin(triggerConnectorEvents, eq(triggerConnectorEvents.triggerId, triggers.triggerId))
    .leftJoin(triggerCronSchedules, eq(triggerCronSchedules.triggerId, triggers.triggerId))
    .leftJoin(triggerAtSchedules, eq(triggerAtSchedules.triggerId, triggers.triggerId))
    .leftJoin(triggerStartRepositories, eq(triggerStartRepositories.triggerId, triggers.triggerId))
    .leftJoin(triggerScheduleDues, eq(triggerScheduleDues.triggerId, triggers.triggerId))
    .leftJoin(triggerSchedulePauses, eq(triggerSchedulePauses.triggerId, triggers.triggerId))
    .leftJoin(triggerScheduleLastRuns, eq(triggerScheduleLastRuns.triggerId, triggers.triggerId))
    .where(triggerId === undefined ? undefined : eq(triggers.triggerId, triggerId))
    .orderBy(triggers.createdAt, triggers.triggerId)
    .all();
};

type TriggerRow = ReturnType<typeof selectTriggerRows>[number];

const startingTriggers = (
  db: DurableDb<typeof tenantSchema>,
  tenantId: string,
  triggerId?: string,
): StoredTrigger[] => {
  const { triggerConditions } = tenantSchema;
  const rows = selectTriggerRows(db, triggerId);
  const stored = db
    .select()
    .from(triggerConditions)
    .where(
      inJsonList(
        triggerConditions.triggerId,
        rows.map((row) => row.triggerId),
      ),
    )
    .orderBy(triggerConditions.position, triggerConditions.value)
    .all();
  const conditions = new Map<string, ConditionRow[]>();
  for (const row of stored) {
    const held = conditions.get(row.triggerId);
    if (held === undefined) conditions.set(row.triggerId, [row]);
    else held.push(row);
  }
  return rows.map((row) => toTrigger(tenantId, row, conditions.get(row.triggerId) ?? []));
};

const scheduleWhen = (row: TriggerRow): ScheduleWhen => {
  if (row.cronExpression !== null && row.cronTimeZone !== null && row.at === null) {
    return { kind: "Cron", expression: row.cronExpression, timeZone: row.cronTimeZone };
  }
  if (row.at !== null && row.cronExpression === null && row.cronTimeZone === null) return { kind: "At", at: row.at };
  throw new Error(
    `schedule trigger ${row.triggerId} holds both a cron and an at time or neither, which the trigger store does not read back`,
  );
};

const scheduleState = (row: TriggerRow): ScheduleState => {
  if (row.dueAt !== null && row.pausedAt === null) return { kind: "Armed", nextRunAt: row.dueAt };
  if (row.dueAt === null && row.pausedAt !== null) {
    return { kind: "Paused", pausedAt: new Date(row.pausedAt).toISOString() };
  }
  throw new Error(
    `schedule trigger ${row.triggerId} holds both a due time and a pause or neither, which the trigger store does not read back`,
  );
};

const scheduleLastRun = (row: TriggerRow): ScheduleLastRun => {
  if (row.lastRunDueAt === null || row.lastRunFiredAt === null) return { kind: "Never" };
  return { kind: "Ran", dueAt: row.lastRunDueAt, firedAt: new Date(row.lastRunFiredAt).toISOString() };
};

const eventSource = (row: TriggerRow, conditionRows: readonly ConditionRow[]) => {
  const conditions = conditionsOf(conditionRows);
  if (row.source === "GitHub" && row.event !== null) return { kind: "GitHub", event: row.event, conditions };
  if (row.source === "Connector" && row.connectorId !== null && row.connectorEvent !== null) {
    return {
      kind: "Connector",
      connectorId: row.connectorId,
      event: row.connectorEvent,
      conditions,
      ...(row.repository !== null ? { repository: row.repository } : {}),
    };
  }
  throw new Error(`trigger ${row.triggerId} holds source ${row.source}, which the trigger store does not read back`);
};

const toTrigger = (tenantId: string, row: TriggerRow, conditionRows: readonly ConditionRow[]): StoredTrigger => {
  const text = shownText(row.prompt, promptKey(tenantId, row.triggerId, row.promptId));
  if (row.source === "Schedule") {
    return StoredTriggerSchema.parse({
      triggerId: row.triggerId,
      tenantId,
      name: row.name,
      source: {
        kind: "Schedule",
        when: scheduleWhen(row),
        ...(row.repository !== null ? { repository: row.repository } : {}),
        state: scheduleState(row),
        lastRun: scheduleLastRun(row),
      },
      personaId: row.personaId,
      model: row.modelNamed === 1 ? row.model : undefined,
      ...text,
      principalId: row.principalId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }
  return StoredTriggerSchema.parse({
    triggerId: row.triggerId,
    tenantId,
    name: row.name,
    source: eventSource(row, conditionRows),
    personaId: row.personaId,
    model: row.modelNamed === 1 ? row.model : undefined,
    ...text,
    principalId: row.principalId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
};

const {
  personas,
  triggerConditions,
  triggerEventLastRuns,
  triggerScheduleDues,
  triggerScheduleFailures,
  triggerScheduleLastRuns,
  triggerSchedulePauses,
  triggers,
  wakeSchedules,
  wakeTriggerLastRuns,
  wakeTriggers,
} = tenantSchema;

const wakePrompt = {
  triggerId: wakeTriggers.triggerId,
  promptId: sql<string | null>`json_extract(${wakeTriggers.details}, '$.promptId')`,
};
const schedulePrompt = {
  triggerId: wakeSchedules.triggerId,
  promptId: sql<string | null>`json_extract(${wakeSchedules.details}, '$.promptId')`,
};

const TRIGGER_ORDER = { ...NAMED_ORDER, NextRun: "nextRunAt", LastRun: "lastRunAt" } as const;

export abstract class TenantTriggers extends TenantWebhooks {
  private signalledWakes: ReadonlyMap<string, number> = new Map();

  protected abstract limitsProfile(): LimitsProfile;

  protected override retireSession(sessionId: string, by: "Stop" | "Archive"): void {
    super.retireSession(sessionId, by);
    const stoppedByPerson = by === "Stop" && this.records.openSubscriptions(sessionId).length > 0;
    this.records.updateSession(sessionId, { details: { stoppedByPerson } });
    if (!stoppedByPerson) this.retireTargets(sessionId);
  }

  protected override appendEvent(event: NewTenantEvent, now: number): number {
    if (event.event === "SubscriptionEnded" && this.records.openSubscriptions(event.sessionId).length === 0) {
      if (this.records.session(event.sessionId)?.details.stoppedByPerson) {
        this.records.updateSession(event.sessionId, { details: { stoppedByPerson: false } });
        this.retireTargets(event.sessionId);
      }
    }
    return super.appendEvent(event, now);
  }

  private retireTargets(sessionId: string): void {
    this.removeWakes(eq(wakeTriggers.sessionId, sessionId), and(eq(wakeSchedules.sessionId, sessionId), wakesSession));
    forgetRefusedWakes(this.records, sessionId);
  }

  private filesOf(rows: { triggerId: string; promptId: string | null }[]): string[] {
    return rows.flatMap(({ triggerId, promptId }) =>
      promptId ? [promptKey(this.tenantName(), triggerId, promptId)] : [],
    );
  }

  protected override promptFiles(tenantId: string, sessionId: string): string[] {
    const db = this.db();
    return [
      ...super.promptFiles(tenantId, sessionId),
      ...this.filesOf(db.select(wakePrompt).from(wakeTriggers).where(eq(wakeTriggers.sessionId, sessionId)).all()),
      ...this.filesOf(
        db.select(schedulePrompt).from(wakeSchedules).where(eq(wakeSchedules.sessionId, sessionId)).all(),
      ),
    ];
  }

  protected removeStarts(where: SQL): { triggerId: string; source: string }[] {
    const { triggerId, source, promptId } = triggers;
    const removed = this.db().delete(triggers).where(where).returning({ triggerId, source, promptId }).all();
    this.dropPrompts(this.filesOf(removed));
    return removed;
  }

  protected removeWakes(triggered: SQL, scheduled?: SQL): number {
    return this.records.transaction(() => {
      const db = this.db();
      const removed = db
        .delete(wakeTriggers)
        .where(triggered)
        .returning({ ...wakePrompt, sessionId: wakeTriggers.sessionId })
        .all();
      const schedules =
        scheduled === undefined
          ? []
          : db
              .delete(wakeSchedules)
              .where(scheduled)
              .returning({
                ...schedulePrompt,
                sessionId: wakeSchedules.sessionId,
                woke: sql`${wakeSchedules.state} = 'Armed' AND ${wakesSession}`.mapWith(Boolean),
              })
              .all();
      this.dropPrompts(this.filesOf([...removed, ...schedules]));
      for (const { triggerId } of schedules) this.noteSchedule(triggerId, null);
      for (const { sessionId } of [...removed, ...schedules.filter(({ woke }) => woke)])
        this.wakeGone(sessionId, Date.now());
      return removed.length + schedules.length;
    });
  }

  private noteSchedule(triggerId: string, next: { when: ScheduleWhen; dueAt: string } | null): void {
    if (!this.clock.keepsHostless()) return;
    const work = { type: "TriggerDue" as const, triggerId };
    if (next === null) this.clock.cancel(work);
    else this.clock.schedule(work, next.when, next.dueAt);
  }

  protected noteSchedules(tenantId: string): void {
    for (const { triggerId, dueAt } of this.armedSchedules()) {
      const { source } = this.presentTrigger(tenantId, triggerId);
      if (source.kind === "Schedule") this.noteSchedule(triggerId, { when: source.when, dueAt });
    }
  }

  private wakeGone(sessionId: string, now: number): void {
    this.restartStoppedTimer(sessionId, now);
    this.records.mayRest(sessionId);
  }

  protected override turnSettled(settled: TurnSettled, now: number): void {
    super.turnSettled(settled, now);
    this.scheduleTurnSettled(settled, now);
  }

  protected listTriggers({
    tenantId,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
    personaId,
    sessionId,
    withTotal,
  }: TenantInput<"listTriggers">): TenantResult<"listTriggers"> {
    const field = orderedBy(order, TRIGGER_ORDER);
    const listed = sessionId === undefined ? this.listedTriggers() : this.listedWakes(sessionId);
    const page = keyset(order, sql`coalesce(${listed[field]}, ${absentKey(order)})`, listed.triggerId, after);
    const matches = and(
      searched(search, sql`${listed.name}`),
      personaId === undefined ? undefined : eq(listed.personaId, personaId),
    );
    const rows = this.db()
      .select()
      .from(listed)
      .where(and(matches, page.where))
      .orderBy(...page.orderBy)
      .limit(limit + 1)
      .all();
    const { items, nextCursor } = pageOf(
      rows,
      limit,
      order,
      (row) => ({ id: row.triggerId, key: row[field] ?? absentKey(order) }),
      ({ triggerId, lastRunAt }) => summaryOf(this.presentTrigger(tenantId, triggerId), lastRunAt),
    );
    const total = withTotal ? this.db().select({ total: count() }).from(listed).where(matches).get()?.total : undefined;
    return { triggers: items, nextCursor, total };
  }

  protected async readSessionView(input: TenantInput<"readSessionView">): Promise<SessionView | null> {
    const page = { ...input, limit: SESSION_VIEW_LIMIT };
    const session = await this.readSession(input.tenantId, input.sessionId);
    if (session === null) return null;
    const listing = this.listTurns(page);
    const { snapshots, nextCursor: olderSnapshots } = this.listSnapshots(page);
    const { handovers, nextCursor: olderHandovers } = this.listCredentialHandovers(page);
    const { failures, nextCursor: olderFailures } = this.listStopFailures(page);
    const { triggers: waking, nextCursor: olderTriggers } = this.listTriggers(page);
    const { turns, nextCursor: olderTurns } = await listing;
    return SessionViewSchema.parse({
      session,
      turns: pageWith(turns, olderTurns),
      snapshots: pageWith(snapshots, olderSnapshots),
      credentialHandovers: pageWith(handovers, olderHandovers),
      stopFailures: pageWith(failures, olderFailures),
      triggers: pageWith(waking, olderTriggers),
    });
  }

  private listedTriggers() {
    const db = this.db();
    const starting = db
      .select({
        triggerId: triggers.triggerId,
        name: sql<string>`${triggers.name}`.as("name"),
        personaId: sql<string>`${triggers.personaId}`.as("persona_id"),
        createdAt: triggers.createdAt,
        updatedAt: triggers.updatedAt,
        nextRunAt: sql<number | null>`${epochMillis(triggerScheduleDues.dueAt)}`.as("next_run_at"),
        lastRunAt: sql<
          number | null
        >`iif(${triggers.source} = 'Schedule', ${triggerScheduleLastRuns.firedAt}, ${triggerEventLastRuns.firedAt})`.as(
          "last_run_at",
        ),
      })
      .from(triggers)
      .leftJoin(triggerScheduleDues, eq(triggerScheduleDues.triggerId, triggers.triggerId))
      .leftJoin(triggerScheduleLastRuns, eq(triggerScheduleLastRuns.triggerId, triggers.triggerId))
      .leftJoin(triggerEventLastRuns, eq(triggerEventLastRuns.triggerId, triggers.triggerId));
    return unionAll(starting, ...this.wakeArms()).as("listed");
  }

  private listedWakes(sessionId: string) {
    return unionAll(...this.wakeArms(sessionId)).as("listed");
  }

  private wakeArms(sessionId?: string) {
    const db = this.db();
    const waking = db
      .select({
        triggerId: wakeTriggers.triggerId,
        name: sql<string>`${wakeTriggers.name}`.as("name"),
        personaId: sql<string>`json_extract(${wakeTriggers.details}, '$.personaId')`.as("persona_id"),
        createdAt: wakeTriggers.createdAt,
        updatedAt: wakeTriggers.updatedAt,
        nextRunAt: sql<number | null>`NULL`.as("next_run_at"),
        lastRunAt: sql<number | null>`${wakeTriggerLastRuns.firedAt}`.as("last_run_at"),
      })
      .from(wakeTriggers)
      .leftJoin(wakeTriggerLastRuns, eq(wakeTriggerLastRuns.triggerId, wakeTriggers.triggerId))
      .where(sessionId === undefined ? undefined : eq(wakeTriggers.sessionId, sessionId));
    const scheduled = db
      .select({
        triggerId: wakeSchedules.triggerId,
        name: sql<string>`${wakeSchedules.name}`.as("name"),
        personaId: sql<string>`json_extract(${wakeSchedules.details}, '$.personaId')`.as("persona_id"),
        createdAt: wakeSchedules.createdAt,
        updatedAt: wakeSchedules.updatedAt,
        nextRunAt: sql<
          number | null
        >`iif(${wakeSchedules.state} = 'Armed', ${epochMillis(wakeSchedules.dueAt)}, NULL)`.as("next_run_at"),
        lastRunAt: sql<number | null>`json_extract(${wakeSchedules.details}, '$.lastRun.firedAt')`.as("last_run_at"),
      })
      .from(wakeSchedules)
      .where(sessionId === undefined ? undefined : and(eq(wakeSchedules.sessionId, sessionId), wakesSession));
    return [waking, scheduled] as const;
  }

  protected allTriggers(tenantId: string): StoredTrigger[] {
    const db = this.db();
    const wakes = [
      ...db.select({ triggerId: wakeTriggers.triggerId }).from(wakeTriggers).all(),
      ...db.select({ triggerId: wakeSchedules.triggerId }).from(wakeSchedules).all(),
    ];
    return [
      ...startingTriggers(db, tenantId),
      ...wakes.map(({ triggerId }) => this.presentTrigger(tenantId, triggerId)),
    ].sort((a, b) => a.createdAt - b.createdAt || (a.triggerId < b.triggerId ? -1 : 1));
  }

  protected getTrigger(tenantId: string, triggerId: string): StoredTrigger | null {
    const db = this.db();
    const wake = wakeTrigger(db, triggerId);
    if (wake !== null) return triggerOfWake(tenantId, wake);
    const schedule = wakeSchedule(db, triggerId);
    if (schedule !== null) return triggerOfSchedule(tenantId, schedule);
    return startingTriggers(db, tenantId, triggerId)[0] ?? null;
  }

  protected pauseTrigger(tenantId: string, triggerId: string, now: number): StoredTrigger | null {
    return this.changeSchedule(tenantId, triggerId, now, true);
  }

  protected resumeTrigger(tenantId: string, triggerId: string, now: number): StoredTrigger | null {
    return this.changeSchedule(tenantId, triggerId, now, false);
  }

  private changeSchedule(tenantId: string, triggerId: string, now: number, pause: boolean): StoredTrigger | null {
    const current = this.getTrigger(tenantId, triggerId);
    if (current === null) return null;
    const { source } = current;
    if (source.kind !== "Schedule") return current;
    if ((pause && source.state.kind === "Paused") || (!pause && source.state.kind === "Armed")) return current;
    const dueAt = pause ? null : nextScheduleDue(source.when, now);
    this.records.transaction(() => {
      this.setScheduleState(triggerId, dueAt, now);
      this.noteSchedule(triggerId, dueAt === null ? null : { when: source.when, dueAt });
      if (pause && current.sessionId !== undefined) this.wakeGone(current.sessionId, now);
    });
    return this.presentTrigger(tenantId, triggerId);
  }

  private setScheduleState(triggerId: string, dueAt: string | null, now: number): void {
    const db = this.db();
    const wake = wakeSchedule(db, triggerId);
    if (wake !== null) {
      updateWakeSchedule(db, wake, {
        ...(dueAt === null ? { state: "Paused" } : { state: "Armed", dueAt }),
        updatedAt: Math.max(now, wake.updatedAt + 1),
        details: { pausedAt: dueAt === null ? now : undefined, failure: undefined },
      });
      return;
    }
    db.delete(triggerScheduleFailures).where(eq(triggerScheduleFailures.triggerId, triggerId)).run();
    db.delete(triggerScheduleDues).where(eq(triggerScheduleDues.triggerId, triggerId)).run();
    db.delete(triggerSchedulePauses).where(eq(triggerSchedulePauses.triggerId, triggerId)).run();
    if (dueAt === null) db.insert(triggerSchedulePauses).values({ triggerId, pausedAt: now }).run();
    else db.insert(triggerScheduleDues).values({ triggerId, dueAt }).run();
    db.update(triggers)
      .set({ updatedAt: sql`MAX(${now}, ${triggers.updatedAt} + 1)` })
      .where(eq(triggers.triggerId, triggerId))
      .run();
  }

  private db(): DurableDb<typeof tenantSchema> {
    return durableDb(this.ctx.storage, tenantSchema);
  }

  protected async createTrigger(
    tenantId: string,
    create: TriggerCreate,
    principalId: string,
    now: number,
    caller: TenantInput<"createTrigger">["caller"],
  ): Promise<Created> {
    const triggerId = newId();
    const text = await this.writePrompt(triggerId, { prompt: create.prompt });
    const refused = this.addTrigger(triggerId, { ...create, ...text }, principalId, now, caller);
    if (refused === null) return { kind: "Created", trigger: this.presentTrigger(tenantId, triggerId) };
    await this.deleteObjects(this.filesOf([{ triggerId, promptId: text.promptId }]));
    return refused;
  }

  private addTrigger(
    triggerId: string,
    create: TriggerCreate & StoredPrompt,
    principalId: string,
    now: number,
    caller: TenantInput<"createTrigger">["caller"],
  ): Exclude<Created, { kind: "Created" }> | null {
    if (!this.personaHeld(create.personaId)) return { kind: "PersonaNotFound" };
    const { sessionId, handover } = create;
    if (handover !== undefined) {
      if (this.records.session(handover.sessionId) === null) return { kind: "NotFound" };
    }
    if (sessionId !== undefined) {
      const refused = this.targetRefused(sessionId, create);
      if (refused?.kind === "LimitReached" && caller.kind === "Turn") this.wakeRefused(caller, create.name);
      if (refused !== null) return refused;
    }
    const wokenId = sessionId ?? handover?.sessionId;
    if (this.triggerNameTaken(create.name)) return { kind: "NameTaken" };
    if (wokenId === undefined) {
      this.records.transaction(() => this.insertTrigger(triggerId, create, principalId, now));
    } else {
      const armedBySessionId = sessionId !== undefined && caller.kind === "Turn" ? caller.sessionId : undefined;
      this.insertWake(triggerId, wokenId, create, { principalId, armedBySessionId }, now);
      if (sessionId !== undefined) wakeAccepted(this.records, sessionId, create.name);
    }
    return null;
  }

  private insertWake(
    triggerId: string,
    sessionId: string,
    { name, source, prompt, promptId, personaId, model, handover }: TriggerCreate & StoredPrompt,
    by: { principalId: string; armedBySessionId: string | undefined },
    now: number,
  ): void {
    const shared = { ...by, prompt, promptId, personaId, model };
    if (source.kind === "Schedule") {
      const { when, repository } = source;
      const dueAt = nextScheduleDue(when, now);
      insertWakeSchedule(this.db(), {
        triggerId,
        sessionId,
        name,
        createdAt: now,
        updatedAt: now,
        state: "Armed",
        dueAt,
        details: { ...shared, wakes: handover === undefined ? "Session" : "Handover", when, repository },
      });
      this.noteSchedule(triggerId, { when, dueAt });
      return;
    }
    const wake = wakeOf({ sessionId, wakeName: name, name }, source, shared, now);
    const held = this.heldWakes();
    this.storeWakes(sessionId, held, [...held, wake], now, () => insertWakeTrigger(this.db(), { ...wake, triggerId }));
  }

  private async wakesWithText(sessionId: string, wakeName: string): Promise<WakeTrigger[]> {
    const held = this.heldWakes().filter((wake) => wake.sessionId === sessionId && wake.wakeName === wakeName);
    const wakes = held.flatMap(({ triggerId }) => wakeTrigger(this.db(), triggerId) ?? []);
    const texts = wakes.map(async (wake) => {
      const shown = triggerOfWake(this.tenantName(), wake);
      await readPrompt(this.env.STORE, shown);
      return { ...wake, details: { ...wake.details, prompt: shown.prompt } };
    });
    return Promise.all(texts);
  }

  protected async setWakeTriggers(input: TenantInput<"setWakeTriggers">): Promise<WakeSet> {
    const { sessionId, wakeName, triggers: wanted, principalId, caller, now } = input;
    const present = await this.wakesWithText(sessionId, wakeName);
    const session = this.records.session(sessionId);
    if (session === null) return { kind: "NotFound" };
    const armedBySessionId = caller.kind === "Turn" ? caller.sessionId : undefined;
    const { personaId } = session;
    const wakes = wanted.map(({ triggerId, source, prompt }, index) => ({
      ...wakeOf(
        { sessionId, wakeName, name: `wake-${sessionId}-${wakeName}-${index + 1}` },
        source,
        { principalId, armedBySessionId, prompt, personaId, model: undefined },
        now,
      ),
      triggerId,
    }));
    const written: (StoredPrompt & { triggerId: string })[] = [];
    const unwritten = () => {
      const held = present.filter(({ triggerId }) => wakeTrigger(this.db(), triggerId) !== null);
      return wakes.filter(
        (wake) =>
          repeatedOf(held, wake) === undefined && written.every(({ triggerId }) => triggerId !== wake.triggerId),
      );
    };
    for (let owed = unwritten(); owed.length > 0; owed = unwritten()) {
      const texts = owed.map(({ triggerId, details: { prompt } }) => ({ triggerId, prompt }));
      const more = await this.writePrompts(texts).catch((error: unknown) => {
        this.dropPrompts(this.filesOf(written));
        throw error;
      });
      written.push(...more);
    }
    const set = this.placeWakes(input, wakes, present, written);
    await this.deleteObjects(
      this.filesOf(written.filter(({ triggerId }) => wakeTrigger(this.db(), triggerId) === null)),
    );
    return set;
  }

  private placeWakes(
    { tenantId, sessionId, wakeName, triggers: wanted, caller, now }: TenantInput<"setWakeTriggers">,
    wakes: WakeTrigger[],
    present: WakeTrigger[],
    written: (StoredPrompt & { triggerId: string })[],
  ): WakeSet {
    const session = this.records.session(sessionId);
    if (session === null) return { kind: "NotFound" };
    const ended = endedState(session);
    if (ended !== null) return ended;

    const db = this.db();
    const held = this.heldWakes();
    const replaces = (wake: { sessionId: string; wakeName: string }): boolean =>
      wake.sessionId === sessionId && wake.wakeName === wakeName;
    const others = held.filter((wake) => !replaces(wake));
    const untargeted = this.wakesRefused(
      session,
      wanted.map(({ source }) => source),
      others,
      held.length - others.length,
    );
    if (untargeted?.kind === "LimitReached" && caller.kind === "Turn") this.wakeRefused(caller, wakeName);
    if (untargeted !== null) return untargeted;

    const listed = this.listedTriggers();
    const named = db
      .select({ triggerId: listed.triggerId, name: listed.name, lastRunAt: listed.lastRunAt })
      .from(listed)
      .where(
        inJsonList(
          sql`${listed.name}`,
          wakes.map((wake) => wake.name),
        ),
      )
      .all();
    const replaced = held.filter(replaces).map((wake) => wake.triggerId);
    const taken = named.filter((trigger) => !replaced.includes(trigger.triggerId)).map((trigger) => trigger.name);
    const refused = wakes.findIndex((wake) => taken.includes(wake.name));
    if (refused !== -1) return { kind: "NameTaken", place: refused + 1 };

    const kept = present.filter(({ triggerId }) => replaced.includes(triggerId));
    const set = wakes.map((wake) => {
      const { prompt, promptId } = {
        ...wake.details,
        ...written.find(({ triggerId }) => triggerId === wake.triggerId),
      };
      return repeatedOf(kept, wake) ?? { ...wake, details: { ...wake.details, prompt, promptId } };
    });
    const removedTriggerIds = replaced.filter((id) => set.every((wake) => wake.triggerId !== id));
    this.storeWakes(sessionId, held, [...others, ...set], now, () => {
      if (removedTriggerIds.length > 0) {
        const removing = inJsonList(wakeTriggers.triggerId, removedTriggerIds);
        this.dropPrompts(this.filesOf(db.delete(wakeTriggers).where(removing).returning(wakePrompt).all()));
      }
      for (const wake of set) if (!replaced.includes(wake.triggerId)) insertWakeTrigger(db, wake);
      wakeAccepted(this.records, sessionId, wakeName);
      if (removedTriggerIds.length > 0) this.wakeGone(sessionId, now);
    });
    const lastRunOf = (triggerId: string) => named.find((kept) => kept.triggerId === triggerId)?.lastRunAt ?? null;
    return {
      kind: "Set",
      triggers: set.map((wake) => summaryOf(triggerOfWake(tenantId, wake), lastRunOf(wake.triggerId))),
      removedTriggerIds,
    };
  }

  private storeWakes(
    sessionId: string,
    before: readonly { sessionId: string }[],
    after: readonly { sessionId: string }[],
    now: number,
    store: () => void,
  ): void {
    const { signalled, signals } = wakeSignals(this.signalledWakes, sessionId, before, after, this.limitsProfile());
    this.records.transaction(() => {
      store();
      for (const signal of signals) this.appendEvent(signal, now);
    });
    this.signalledWakes = signalled;
  }

  private heldWakes() {
    const { triggerId, sessionId, wakeName } = wakeTriggers;
    return this.db().select({ triggerId, sessionId, wakeName }).from(wakeTriggers).all();
  }

  private wakesRefused(
    { sessionId, details }: SessionRecord,
    sources: readonly TriggerCreate["source"][],
    others: readonly { sessionId: string }[],
    replaced: number,
  ): PlacedRefusal | null {
    const unattached = sources.findIndex(
      (source) => source.kind === "Connector" && !details.connectorIds.includes(source.connectorId),
    );
    if (unattached !== -1) return { kind: "ConnectorNotAttached", place: unattached + 1 };
    if (sources.length <= replaced) return null;
    const { wakeTriggersPerSession, wakeTriggersPerTenant } = this.limitsProfile();
    const ofSession = others.filter((wake) => wake.sessionId === sessionId);
    const inSession = { scope: "Session", held: ofSession.length, hard: wakeTriggersPerSession.hard } as const;
    const inTenant = { scope: "Tenant", held: others.length, hard: wakeTriggersPerTenant.hard } as const;
    const fullest = roomOf(inTenant) < roomOf(inSession) ? inTenant : inSession;
    const room = roomOf(fullest);
    return sources.length <= room ? null : { kind: "LimitReached", ...fullest, place: room + 1 };
  }

  private targetRefused(sessionId: string, create: TriggerCreate): Exclude<Created, { kind: "Created" }> | null {
    const session = this.records.session(sessionId);
    if (session === null) return { kind: "NotFound" };
    const ended = endedState(session);
    if (ended !== null) return ended;
    const model = session.details.modelSource === "Harness" ? undefined : session.model;
    const otherModel = model !== undefined && create.model !== undefined && create.model !== model;
    if (session.personaId !== create.personaId || otherModel) {
      return { kind: "SessionMismatch", personaId: session.personaId, model };
    }
    if (create.source.kind === "Schedule") return null;
    const refused = this.wakesRefused(session, [create.source], this.heldWakes(), 0);
    if (refused === null) return null;
    const { place: _place, ...refusal } = refused;
    return refusal;
  }

  protected async updateTrigger(
    tenantId: string,
    triggerId: string,
    patch: TriggerPatch,
    principalId: string,
    now: number,
  ): Promise<Updated> {
    const text = patch.prompt === undefined ? null : await this.writePrompt(triggerId, { prompt: patch.prompt });
    const refused = this.changeTrigger(tenantId, triggerId, patch, text, principalId, now);
    if (refused === null) return { kind: "Updated", trigger: this.presentTrigger(tenantId, triggerId) };
    if (text !== null) await this.deleteObjects(this.filesOf([{ triggerId, promptId: text.promptId }]));
    return refused;
  }

  private changeTrigger(
    tenantId: string,
    triggerId: string,
    patch: TriggerPatch,
    text: StoredPrompt | null,
    principalId: string,
    now: number,
  ): Exclude<Updated, { kind: "Updated" }> | null {
    const current = this.getTrigger(tenantId, triggerId);
    if (current === null) return { kind: "NotFound" };
    if (current.sessionId !== undefined || current.handover !== undefined) return { kind: "Targeted" };
    if (patch.personaId !== undefined && !this.personaHeld(patch.personaId)) return { kind: "PersonaNotFound" };
    const { name = current.name } = patch;
    if (name !== current.name && this.triggerNameTaken(name)) return { kind: "NameTaken" };
    const writtenAt = Math.max(now, Date.now());
    this.records.transaction(() =>
      this.replaceTrigger(
        triggerId,
        { ...current, ...patch },
        text,
        patch.source === undefined,
        current.source,
        principalId,
        writtenAt,
      ),
    );
    return null;
  }

  protected deleteTrigger(triggerId: string): boolean {
    if (this.removeWakes(eq(wakeTriggers.triggerId, triggerId), eq(wakeSchedules.triggerId, triggerId)) > 0)
      return true;
    return this.removeStarting(triggerId) !== undefined;
  }

  private removeStarting(triggerId: string): { source: string } | undefined {
    const [removed] = this.removeStarts(eq(triggers.triggerId, triggerId));
    if (removed?.source === "Schedule") this.noteSchedule(triggerId, null);
    return removed;
  }

  protected deleteConfigTrigger(triggerId: string): TriggerRouteDelta {
    const removed = this.removeStarting(triggerId);
    if (removed === undefined || removed.source === "Schedule") return null;
    return { kind: "Drop", triggerId };
  }

  protected async writeConfigTexts(writes: ConfigWrite[]): Promise<ConfigTexts> {
    const texts = writes.flatMap((write) => {
      if (write.kind !== "CreateTrigger" && write.kind !== "UpdateTrigger") return [];
      const triggerId = write.kind === "CreateTrigger" ? newId() : write.triggerId;
      return [{ write, triggerId, prompt: write.trigger.prompt }];
    });
    return new Map((await this.writePrompts(texts)).map(({ write, ...text }) => [write, text]));
  }

  protected deleteConfigTexts(texts: ConfigTexts): Promise<void> {
    return this.deleteObjects(this.filesOf([...texts.values()]));
  }

  protected writeConfigTrigger(
    tenantId: string,
    creates: boolean,
    trigger: ConfigTrigger,
    text: ConfigText | undefined,
    principalId: string,
    now: number,
  ): TriggerRouteDelta {
    const { personaName, ...fields } = trigger;
    const persona = this.db()
      .select({ personaId: personas.personaId })
      .from(personas)
      .where(eq(personas.name, personaName))
      .get();
    if (persona === undefined) {
      throw new Error(`trigger ${trigger.name} names persona ${personaName}, which the apply did not hold`);
    }
    if (text === undefined) throw new Error(`trigger ${trigger.name} is applied before its prompt was written`);
    const { triggerId } = text;
    const write = { ...fields, ...text, personaId: persona.personaId };
    if (creates) {
      this.insertTrigger(triggerId, write, principalId, now);
      return write.source.kind === "Schedule"
        ? null
        : { kind: "Project", trigger: this.presentTrigger(tenantId, triggerId) };
    }
    const previous = this.previousSource(tenantId, triggerId, trigger.name);
    this.replaceTrigger(triggerId, write, text, false, previous, principalId, now, true);
    const updated = this.presentTrigger(tenantId, triggerId);
    if (updated.source.kind !== "Schedule") return { kind: "Project", trigger: updated };
    if (previous.kind !== "Schedule") return { kind: "Drop", triggerId, updatedAt: updated.updatedAt };
    return null;
  }

  private previousSource(tenantId: string, triggerId: string, name: string): PreviousSource {
    const stored = this.db()
      .select({ source: triggers.source })
      .from(triggers)
      .where(eq(triggers.triggerId, triggerId))
      .get()?.source;
    if (stored === undefined) throw new Error(`trigger ${name} vanished during the apply`);
    if (stored === "GitHub" || stored === "Connector") return { kind: stored };
    const current = this.getTrigger(tenantId, triggerId);
    if (current === null || current.source.kind !== "Schedule") {
      throw new Error(`trigger ${name} holds source ${stored}, which the apply cannot replace`);
    }
    return current.source;
  }

  protected async fireDueSchedules(
    tenantId: string,
    now: number,
    check: (trigger: Trigger) => Outcome<HarnessCatalogEntry>,
    ring?: Ring,
  ): Promise<void> {
    const due = this.armedSchedules({ dueBy: ring?.dueAt ?? new Date(now).toISOString(), only: ring?.only }).sort(
      (a, b) => (a.dueAt === b.dueAt ? a.triggerId.localeCompare(b.triggerId) : a.dueAt.localeCompare(b.dueAt)),
    );
    for (const row of due) {
      const trigger = this.getTrigger(tenantId, row.triggerId);
      if (trigger === null || trigger.source.kind !== "Schedule") continue;
      const { source } = trigger;
      if (source.state.kind !== "Armed" || source.state.nextRunAt !== row.dueAt) continue;
      await this.fireSchedule(trigger, row.dueAt, now, check, ring);
    }
  }

  private armedSchedules({ dueBy, only }: { dueBy?: string; only?: string | undefined } = {}): {
    triggerId: string;
    dueAt: string;
  }[] {
    const db = this.db();
    const wanted = ({ triggerId, dueAt }: typeof triggerScheduleDues | typeof wakeSchedules): SQL | undefined =>
      and(dueBy === undefined ? undefined : lte(dueAt, dueBy), only === undefined ? undefined : eq(triggerId, only));
    return [
      ...db.select().from(triggerScheduleDues).where(wanted(triggerScheduleDues)).all(),
      ...db
        .select({ triggerId: wakeSchedules.triggerId, dueAt: wakeSchedules.dueAt })
        .from(wakeSchedules)
        .where(and(eq(wakeSchedules.state, "Armed"), wanted(wakeSchedules)))
        .all(),
    ];
  }

  protected async triggerFired(
    input: TriggerFired,
    check: (trigger: Trigger) => Outcome<HarnessCatalogEntry>,
  ): Promise<Fired> {
    const trigger = this.getTrigger(input.tenantId, input.triggerId);
    if (trigger === null) return { kind: "NotFound" };
    if (trigger.source.kind === "Schedule" && input.fired.kind !== "Refused") {
      return this.fireSchedule(trigger, input.deliveryId, input.now, check);
    }
    const repeated = this.repeatedFire(trigger, input.deliveryId, input.now);
    if (repeated !== null) return repeated;
    const origin = { kind: "Trigger" as const, triggerId: trigger.triggerId, deliveryId: input.deliveryId };
    if (input.fired.kind === "Refused") return this.refuseFire(trigger, origin, input.fired.refusal, input.now);
    return this.dispatch(trigger, input.deliveryId, input.fired.prompt, input.fired.repository, input.now, check);
  }

  private async fireSchedule(
    trigger: StoredTrigger,
    deliveryId: string,
    now: number,
    check: (trigger: Trigger) => Outcome<HarnessCatalogEntry>,
    ring?: Ring,
  ): Promise<Fired> {
    const { source } = trigger;
    if (source.kind !== "Schedule") throw new Error(`trigger ${trigger.triggerId} is not a schedule`);
    const repeated = this.repeatedFire(trigger, deliveryId, now);
    if (repeated !== null) return repeated;
    if (trigger.sessionId === undefined && source.repository === undefined) {
      throw new Error(`schedule trigger ${trigger.triggerId} starts a session without a repository`);
    }
    await readPrompt(this.env.STORE, trigger);
    const fired = this.dispatch(trigger, deliveryId, trigger.prompt, source.repository, now, check, ring);
    return fired.catch((error: unknown) => {
      if (!(error instanceof SettingsUnreadError)) throw error;
      const origin = { kind: "Trigger" as const, triggerId: trigger.triggerId, deliveryId };
      return this.refuseFire(trigger, origin, refusalOf(settingsUnread(trigger.personaId, error)), now);
    });
  }

  private repeatedFire(trigger: Trigger, deliveryId: string, now: number): Fired | null {
    const { source } = trigger;
    if (source.kind !== "Schedule") {
      const sessionId = this.startedFor({ triggerId: trigger.triggerId, deliveryId });
      return sessionId === null ? null : { kind: "Repeated", sessionId };
    }
    return this.records.transaction<Fired | null>(() => {
      const sessionId = this.startedFor({ triggerId: trigger.triggerId, deliveryId });
      const delivered = source.lastRun.kind === "Ran" && Date.parse(source.lastRun.dueAt) >= Date.parse(deliveryId);
      if (sessionId === null && !delivered) return null;
      this.consumeScheduleDue(trigger.triggerId, source, deliveryId, now, { remove: false, ran: false });
      return sessionId === null ? { kind: "NotFound" } : { kind: "Repeated", sessionId };
    });
  }

  private async dispatch(
    trigger: Trigger,
    deliveryId: string,
    basePrompt: string,
    repository: string | undefined,
    now: number,
    check: (trigger: Trigger) => Outcome<HarnessCatalogEntry>,
    ring?: Ring,
  ): Promise<Fired> {
    const origin = { kind: "Trigger" as const, triggerId: trigger.triggerId, deliveryId };
    const tenantId = trigger.tenantId;
    if (trigger.sessionId !== undefined) {
      return this.sendTargeted(tenantId, trigger, trigger.sessionId, origin, basePrompt, now, ring);
    }
    const checked = check(trigger);
    if (!checked.ok) return this.refuseFire(trigger, origin, refusalOf(checked), now);
    const entry = checked.value;
    if (repository === undefined) {
      throw new Error(`schedule trigger ${trigger.triggerId} starts a session without a repository`);
    }
    const handover = trigger.handover;
    const tags = handover === undefined ? [] : (this.records.session(handover.sessionId)?.details.tags ?? []);
    const prompt =
      handover === undefined
        ? basePrompt
        : `${basePrompt}\n\nTake over from session ${handover.sessionId}. Read the old session's transcript with tumpel_transcript_read.`;
    const session: NewSession = {
      principalId: trigger.principalId,
      startedBy: origin,
      harness: entry.harness,
      harnessVersion: entry.harnessVersion,
      endpoint: apiOriginOf(this.env),
      start: {
        personaId: trigger.personaId,
        repository,
        ...(trigger.model === undefined ? {} : { model: trigger.model }),
        prompt,
        tags,
      },
    };
    const claim = trigger.source.kind === "Schedule" ? this.scheduleClaim(trigger, deliveryId, now) : null;
    const begun = await this.startSession(tenantId, session, now, claim);
    if (begun.kind === "NotFound") {
      const sessionId = this.startedFor({ triggerId: trigger.triggerId, deliveryId });
      return sessionId === null ? { kind: "NotFound" } : { kind: "Repeated", sessionId };
    }
    if (begun.kind === "Unplaced" || begun.kind === "Draining") tryAgainLater(ring, begun);
    const started = placed(begun, entry.harness);
    if (started.ok) return { kind: "Started", started: started.value };
    return this.refuseFire(trigger, origin, refusalOf(started), now);
  }

  private async sendTargeted(
    tenantId: string,
    trigger: Trigger,
    sessionId: string,
    origin: Origin,
    prompt: string,
    now: number,
    ring: Ring | undefined,
  ): Promise<Fired> {
    let taken = false;
    const scheduleClaim =
      trigger.source.kind === "Schedule" ? this.scheduleClaim(trigger, origin.deliveryId, now) : null;
    const claim: Claim = () => {
      if (this.records.session(sessionId) === null) return { kind: "NotFound" };
      if (scheduleClaim !== null) {
        const refused = scheduleClaim();
        taken = refused !== null;
        return refused;
      }
      taken = !this.deleteTrigger(trigger.triggerId);
      return taken ? { kind: "NotFound" } : null;
    };
    const hosts = await this.hostRecords(tenantId);
    const sent = await this.sendTurn(tenantId, sessionId, { prompt }, origin, hosts, now, claim);
    if (sent.kind === "Sent") return { kind: "Sent", sessionId, turnId: sent.turn.turnId };
    if (taken || this.getTrigger(tenantId, trigger.triggerId) === null) return { kind: "NotFound" };
    tryAgainLater(ring, sent);
    const session = await this.readSession(tenantId, sessionId);
    const refusal = refusalOf(
      session === null ? sessionNotFound(sessionId) : sendFailure(sent, sessionId, session, hosts),
    );
    return this.refuseFire(trigger, origin, refusal, now, sent.kind === "NotFound" || sent.kind === "Failed");
  }

  private refuseFire(
    trigger: Trigger,
    origin: Origin,
    refusal: TriggerStartRefusal,
    now: number,
    remove = false,
  ): Fired {
    const recorded = this.records.transaction(() => {
      const { triggerId, tenantId } = trigger;
      if (this.getTrigger(tenantId, triggerId) === null) return false;
      const db = this.db();
      const wake = wakeTrigger(db, triggerId);
      const armer = (wake ?? wakeSchedule(db, triggerId))?.details.armedBySessionId;
      if (
        trigger.source.kind === "Schedule" &&
        this.scheduleClaim(trigger, origin.deliveryId, now, remove)() !== null
      ) {
        return false;
      }
      if (trigger.source.kind !== "Schedule") {
        if (!remove) this.records.ran(wake === null ? triggerEventLastRuns : wakeTriggerLastRuns, triggerId, now);
        else if (!this.deleteTrigger(triggerId)) return false;
      }
      const event = {
        event: "TriggerStartRefused",
        ...(trigger.sessionId === undefined ? {} : { sessionId: trigger.sessionId }),
        triggerId: origin.triggerId,
        deliveryId: origin.deliveryId,
        refusal,
      } satisfies NewTenantEvent;
      const eventId = this.appendEvent(event, now);
      if (armer !== undefined && this.records.session(armer) !== null) this.deliverTriggerRefusal(armer, eventId, now);
      return true;
    });
    if (!recorded) return { kind: "NotFound" };
    return remove ? { kind: "Gone", refusal } : { kind: "Refused", refusal };
  }

  private scheduleClaim(trigger: Trigger, deliveryId: string, now: number, remove = false): Claim {
    const source = trigger.source.kind === "Schedule" ? trigger.source : null;
    if (source === null) throw new Error(`trigger ${trigger.triggerId} is not a schedule`);
    return () =>
      this.consumeScheduleDue(trigger.triggerId, source, deliveryId, now, { remove, ran: true })
        ? null
        : { kind: "NotFound" };
  }

  private consumeScheduleDue(
    triggerId: string,
    { when }: StoredSchedule,
    deliveryId: string,
    now: number,
    { remove, ran }: { remove: boolean; ran: boolean },
  ): boolean {
    const db = this.db();
    const wake = wakeSchedule(db, triggerId);
    const due = and(eq(triggerScheduleDues.triggerId, triggerId), eq(triggerScheduleDues.dueAt, deliveryId));
    const claimed =
      wake === null
        ? db.select({ dueAt: triggerScheduleDues.dueAt }).from(triggerScheduleDues).where(due).get() !== undefined
        : wake.state === "Armed" && wake.dueAt === deliveryId;
    if (!claimed) return false;
    if (remove || when.kind === "At") return this.deleteTrigger(triggerId);
    const dueAt = nextScheduleDue(when, now);
    const lastRun = { dueAt: deliveryId, firedAt: now };
    if (wake !== null) {
      updateWakeSchedule(db, wake, { dueAt, details: ran ? { lastRun } : {} });
      return true;
    }
    db.update(triggerScheduleDues).set({ dueAt }).where(due).run();
    if (ran)
      db.insert(triggerScheduleLastRuns)
        .values({ triggerId, ...lastRun })
        .onConflictDoUpdate({ target: triggerScheduleLastRuns.triggerId, set: lastRun })
        .run();
    return true;
  }

  private personaHeld(personaId: string): boolean {
    const held = this.db()
      .select({ personaId: personas.personaId })
      .from(personas)
      .where(eq(personas.personaId, personaId))
      .get();
    return held !== undefined;
  }

  protected triggerNameTaken(name: string): boolean {
    const listed = this.listedTriggers();
    return this.db().select().from(listed).where(eq(listed.name, name)).get() !== undefined;
  }

  private insertTrigger(
    triggerId: string,
    trigger: TriggerCreate & StoredPrompt,
    principalId: string,
    now: number,
  ): void {
    const { source } = trigger;
    this.db()
      .insert(triggers)
      .values({
        triggerId,
        name: trigger.name,
        source: source.kind,
        personaId: trigger.personaId,
        model: trigger.model ?? UNNAMED_MODEL,
        modelNamed: Number(trigger.model !== undefined),
        prompt: trigger.prompt,
        promptId: trigger.promptId,
        principalId,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    if (source.kind === "Schedule") {
      this.writeScheduleRows(triggerId, source, now);
      return;
    }
    this.writeEventRows(triggerId, source);
  }

  private replaceTrigger(
    triggerId: string,
    trigger: Omit<TriggerCreate, "prompt">,
    text: StoredPrompt | null,
    metadataOnly: boolean,
    previous: PreviousSource,
    principalId: string,
    now: number,
    preservePause = false,
  ): void {
    const { source } = trigger;
    const db = this.db();
    if (text !== null)
      this.dropPrompts(this.filesOf(db.select().from(triggers).where(eq(triggers.triggerId, triggerId)).all()));
    db.update(triggers)
      .set({
        name: trigger.name,
        source: source.kind,
        personaId: trigger.personaId,
        model: trigger.model ?? UNNAMED_MODEL,
        modelNamed: Number(trigger.model !== undefined),
        ...(text === null ? {} : { prompt: text.prompt, promptId: text.promptId }),
        principalId,
        updatedAt: sql`MAX(${now}, ${triggers.updatedAt} + 1)`,
      })
      .where(eq(triggers.triggerId, triggerId))
      .run();
    if (metadataOnly) return;
    if (previous.kind === "GitHub" && source.kind === "GitHub") {
      db.insert(tenantSchema.triggerGithubEvents)
        .values({ triggerId, event: source.event })
        .onConflictDoUpdate({ target: tenantSchema.triggerGithubEvents.triggerId, set: { event: source.event } })
        .run();
      db.delete(tenantSchema.triggerConditions).where(eq(tenantSchema.triggerConditions.triggerId, triggerId)).run();
      this.writeConditions(triggerId, source.conditions);
      return;
    }
    const keptPaused =
      preservePause && previous.kind === "Schedule" && previous.state.kind === "Paused" && source.kind === "Schedule";
    if (previous.kind === "Schedule") this.clearScheduleRows(triggerId, previous, keptPaused);
    else this.clearEventRows(triggerId);
    if (source.kind === "Schedule") {
      this.writeScheduleRows(triggerId, source, now, !keptPaused);
      return;
    }
    if (previous.kind === "Schedule") {
      db.delete(tenantSchema.triggerScheduleLastRuns)
        .where(eq(tenantSchema.triggerScheduleLastRuns.triggerId, triggerId))
        .run();
    }
    this.writeEventRows(triggerId, source);
  }

  private clearEventRows(triggerId: string): void {
    const db = this.db();
    db.delete(tenantSchema.triggerGithubEvents).where(eq(tenantSchema.triggerGithubEvents.triggerId, triggerId)).run();
    db.delete(tenantSchema.triggerConnectorEvents)
      .where(eq(tenantSchema.triggerConnectorEvents.triggerId, triggerId))
      .run();
    db.delete(tenantSchema.triggerStartRepositories)
      .where(eq(tenantSchema.triggerStartRepositories.triggerId, triggerId))
      .run();
    db.delete(tenantSchema.triggerConditions).where(eq(tenantSchema.triggerConditions.triggerId, triggerId)).run();
  }

  private writeEventRows(triggerId: string, source: GitHubSource | ConnectorSource): void {
    const db = this.db();
    if (source.kind === "GitHub") {
      db.insert(tenantSchema.triggerGithubEvents).values({ triggerId, event: source.event }).run();
    } else {
      const { connectorId, event, repository } = source;
      db.insert(tenantSchema.triggerConnectorEvents).values({ triggerId, connectorId, event }).run();
      if (repository !== undefined) {
        db.insert(tenantSchema.triggerStartRepositories).values({ triggerId, repository }).run();
      }
    }
    this.writeConditions(triggerId, source.conditions);
  }

  private scheduleTurnSettled(settled: TurnSettled, now: number): void {
    const session = this.records.session(settled.sessionId);
    if (session === null) return;
    const { details } = session;
    const turn = this.records.turn(settled.turnId);
    const settledTurns = turn === null ? [] : [turn, ...this.records.turns(turn.details.foldedTurnIds)];
    const origins = [
      ...settledTurns.flatMap(({ details: { trigger } }) => trigger ?? []),
      ...(details.trigger !== undefined && turn !== null && turn.details.previousTurnId === undefined
        ? [details.trigger]
        : []),
    ].map(({ triggerId }) => triggerId);
    for (const triggerId of new Set(origins)) {
      if (!this.scheduleArmed(triggerId)) continue;
      if (settled.kind === "Completed" || !settled.advancesStreak) {
        this.writeScheduleFailure(triggerId, undefined);
        continue;
      }
      const { reason, turnId, detail } = settled;
      const previous = this.scheduleFailure(triggerId);
      const failureCount = previous?.reason === reason ? previous.failureCount + 1 : 1;
      if (failureCount < REPEATED_NON_TRANSIENT_FAILURE_LIMIT) {
        this.writeScheduleFailure(triggerId, { reason, failureCount, updatedAt: now });
        continue;
      }
      this.setScheduleState(triggerId, null, now);
      this.noteSchedule(triggerId, null);
      const wake = wakeSchedule(this.db(), triggerId);
      const wakes = wake?.details.wakes === "Session";
      if (wakes) this.wakeGone(settled.sessionId, now);
      this.appendEvent(
        {
          event: "TriggerStartRefused",
          ...(wakes ? { sessionId: settled.sessionId } : {}),
          triggerId,
          deliveryId: turnId,
          refusal: triggerFailureRefusal(reason, turnId, detail),
        },
        now,
      );
    }
  }

  protected scheduleArmed(triggerId: string): boolean {
    const db = this.db();
    const wake = wakeSchedule(db, triggerId);
    if (wake !== null) return wake.state === "Armed";
    const due = eq(triggerScheduleDues.triggerId, triggerId);
    return db.select().from(triggerScheduleDues).where(due).get() !== undefined;
  }

  private scheduleFailure(triggerId: string): (Pick<ScheduleFailure, "failureCount"> & { reason: string }) | undefined {
    const db = this.db();
    const wake = wakeSchedule(db, triggerId);
    if (wake !== null) return wake.details.failure;
    return db.select().from(triggerScheduleFailures).where(eq(triggerScheduleFailures.triggerId, triggerId)).get();
  }

  private writeScheduleFailure(triggerId: string, failure: ScheduleFailure | undefined): void {
    const db = this.db();
    const wake = wakeSchedule(db, triggerId);
    if (wake !== null) {
      if (wake.details.failure !== failure) updateWakeSchedule(db, wake, { details: { failure } });
      return;
    }
    if (failure === undefined) {
      db.delete(triggerScheduleFailures).where(eq(triggerScheduleFailures.triggerId, triggerId)).run();
      return;
    }
    db.insert(triggerScheduleFailures)
      .values({ triggerId, ...failure })
      .onConflictDoUpdate({ target: triggerScheduleFailures.triggerId, set: failure })
      .run();
  }

  private clearScheduleRows(triggerId: string, previous: StoredSchedule, keepPause = false): void {
    const db = this.db();
    this.noteSchedule(triggerId, null);
    db.delete(tenantSchema.triggerScheduleFailures)
      .where(eq(tenantSchema.triggerScheduleFailures.triggerId, triggerId))
      .run();
    if (previous.when.kind === "Cron") {
      db.delete(tenantSchema.triggerCronSchedules)
        .where(eq(tenantSchema.triggerCronSchedules.triggerId, triggerId))
        .run();
    } else {
      db.delete(tenantSchema.triggerAtSchedules).where(eq(tenantSchema.triggerAtSchedules.triggerId, triggerId)).run();
    }
    if (previous.state.kind === "Armed") {
      db.delete(tenantSchema.triggerScheduleDues)
        .where(eq(tenantSchema.triggerScheduleDues.triggerId, triggerId))
        .run();
    } else if (!keepPause) {
      db.delete(tenantSchema.triggerSchedulePauses)
        .where(eq(tenantSchema.triggerSchedulePauses.triggerId, triggerId))
        .run();
    }
    if (previous.repository !== undefined) {
      db.delete(tenantSchema.triggerStartRepositories)
        .where(eq(tenantSchema.triggerStartRepositories.triggerId, triggerId))
        .run();
    }
  }

  private writeScheduleRows(triggerId: string, source: ScheduleSource, now: number, arm = true): void {
    const db = this.db();
    const { when, repository } = source;
    if (when.kind === "Cron") {
      db.insert(tenantSchema.triggerCronSchedules)
        .values({ triggerId, expression: when.expression, timeZone: when.timeZone })
        .run();
    } else {
      db.insert(tenantSchema.triggerAtSchedules).values({ triggerId, at: when.at }).run();
    }
    if (arm) {
      const dueAt = nextScheduleDue(when, now);
      db.insert(tenantSchema.triggerScheduleDues).values({ triggerId, dueAt }).run();
      this.noteSchedule(triggerId, { when, dueAt });
    }
    if (repository !== undefined) {
      db.insert(tenantSchema.triggerStartRepositories).values({ triggerId, repository }).run();
    }
  }

  private writeConditions(triggerId: string, conditions: GitHubSource["conditions"]): void {
    for (const { position, field, value } of conditionRows(conditions)) {
      this.db().insert(triggerConditions).values({ triggerId, position, field, value }).run();
    }
  }

  private presentTrigger(tenantId: string, triggerId: string): StoredTrigger {
    const trigger = this.getTrigger(tenantId, triggerId);
    if (trigger === null) throw new Error(`trigger ${triggerId} vanished while it was read back`);
    return trigger;
  }
}
