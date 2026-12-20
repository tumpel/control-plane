import {
  type CreateTriggerResultSchema,
  type ScheduleLastRunSchema,
  type ScheduleStateSchema,
  type TriggerCreateSchema,
  type TriggerFiredInputSchema,
  type TriggerFiredResultSchema,
  type TriggerPatchSchema,
  TriggerSchema,
  TriggerStartRefusalSchema,
  type UpdateTriggerResultSchema,
} from "@tumpel/schemas";
import { and, count, eq, exists, inArray, isNull, lte, ne, notExists, or, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { z } from "zod";
import { boundedTo } from "./bounded-detail.ts";
import type { ConfigTrigger } from "./configs.ts";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import type { HarnessCatalogEntry } from "./harness-catalog.ts";
import type { Outcome } from "./hosts.ts";
import type { Refused } from "./http.ts";
import { newId } from "./id.ts";
import { placed, sendFailure, sessionNotFound } from "./sessions.ts";
import { apiOriginOf } from "./settings.ts";
import type { TenantInput } from "./tenant-api.ts";
import type { NewTenantEvent } from "./tenant-events.ts";
import { nextScheduleDue, type ScheduleWhen } from "./tenant-schedules.ts";
import type { Claim, StartInput, TurnSettled } from "./tenant-sessions.ts";
import { TenantWebhooks } from "./tenant-webhooks.ts";
import { type ConditionRow, conditionRows, conditionsOf } from "./trigger-match.ts";
import { REPEATED_NON_TRANSIENT_FAILURE_LIMIT, triggerFailureRefusal } from "./turn-failures.ts";

export type Trigger = z.infer<typeof TriggerSchema>;
export type TriggerRouteDelta =
  | { kind: "Project"; trigger: Trigger }
  | { kind: "Drop"; triggerId: string; updatedAt?: number }
  | null;
type TriggerCreate = z.infer<typeof TriggerCreateSchema>;
type TriggerPatch = z.infer<typeof TriggerPatchSchema>;
type TriggerFired = z.infer<typeof TriggerFiredInputSchema>;
type TriggerStartRefusal = z.infer<typeof TriggerStartRefusalSchema>;
type Created = z.infer<typeof CreateTriggerResultSchema>["created"];
type Updated = z.infer<typeof UpdateTriggerResultSchema>["updated"];
type Fired = z.infer<typeof TriggerFiredResultSchema>["fired"];
type Origin = { kind: "Trigger"; triggerId: string; deliveryId: string };

const refusalOf = ({ problem }: Refused): TriggerStartRefusal => {
  const detail = `${problem.detail}. ${problem.fix}`;
  return { code: problem.code, detail: boundedTo(TriggerStartRefusalSchema.shape.detail.maxLength, detail) };
};

type GitHubSource = Extract<TriggerCreate["source"], { kind: "GitHub" }>;
type ScheduleSource = Extract<TriggerCreate["source"], { kind: "Schedule" }>;
type StoredSchedule = Extract<Trigger["source"], { kind: "Schedule" }>;
type PreviousSource = { kind: "GitHub" | "Connector" } | StoredSchedule;
type ScheduleState = z.infer<typeof ScheduleStateSchema>;
type ScheduleLastRun = z.infer<typeof ScheduleLastRunSchema>;

type TriggerRow = {
  trigger_id: string;
  name: string;
  source: string;
  event: string | null;
  cron_expression: string | null;
  cron_time_zone: string | null;
  at: string | null;
  repository: string | null;
  handover_session_id: string | null;
  due_at: string | null;
  paused_at: number | null;
  last_run_due_at: string | null;
  last_run_fired_at: number | null;
  persona_id: string;
  model: string;
  prompt: string;
  principal_id: string;
  created_at: number;
  updated_at: number;
  conditions: ConditionRow[];
};

const scheduleWhen = (row: TriggerRow): ScheduleWhen => {
  if (row.cron_expression !== null && row.cron_time_zone !== null && row.at === null) {
    return { kind: "Cron", expression: row.cron_expression, timeZone: row.cron_time_zone };
  }
  if (row.at !== null && row.cron_expression === null && row.cron_time_zone === null) return { kind: "At", at: row.at };
  throw new Error(
    `schedule trigger ${row.trigger_id} holds both a cron and an at time or neither, which the trigger store does not read back`,
  );
};

const scheduleState = (row: TriggerRow): ScheduleState => {
  if (row.due_at !== null && row.paused_at === null) return { kind: "Armed", nextRunAt: row.due_at };
  if (row.due_at === null && row.paused_at !== null) {
    return { kind: "Paused", pausedAt: new Date(row.paused_at).toISOString() };
  }
  throw new Error(
    `schedule trigger ${row.trigger_id} holds both a due time and a pause or neither, which the trigger store does not read back`,
  );
};

const scheduleLastRun = (row: TriggerRow): ScheduleLastRun => {
  if (row.last_run_due_at === null || row.last_run_fired_at === null) return { kind: "Never" };
  return { kind: "Ran", dueAt: row.last_run_due_at, firedAt: new Date(row.last_run_fired_at).toISOString() };
};

const toTrigger = (tenantId: string, row: TriggerRow, sessionId: string | undefined): Trigger => {
  if (row.source === "Schedule") {
    return TriggerSchema.parse({
      triggerId: row.trigger_id,
      tenantId,
      name: row.name,
      source: {
        kind: "Schedule",
        when: scheduleWhen(row),
        ...(row.repository !== null ? { repository: row.repository } : {}),
        state: scheduleState(row),
        lastRun: scheduleLastRun(row),
      },
      personaId: row.persona_id,
      model: row.model,
      prompt: row.prompt,
      principalId: row.principal_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      sessionId,
      ...(row.handover_session_id !== null ? { handover: { sessionId: row.handover_session_id } } : {}),
    });
  }
  if (row.source !== "GitHub" || row.event === null) {
    throw new Error(`trigger ${row.trigger_id} holds source ${row.source}, which the trigger store does not read back`);
  }
  return TriggerSchema.parse({
    triggerId: row.trigger_id,
    tenantId,
    name: row.name,
    source: { kind: "GitHub", event: row.event, conditions: conditionsOf(row.conditions) },
    personaId: row.persona_id,
    model: row.model,
    prompt: row.prompt,
    principalId: row.principal_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    sessionId,
  });
};

const {
  personas,
  sessionTags,
  sessionTriggerOrigins,
  sessions,
  triggerAtSchedules,
  triggerConditions,
  triggerCronSchedules,
  triggerGithubEvents,
  triggerHandovers,
  triggerScheduleDues,
  triggerScheduleLastRuns,
  triggerSchedulePauses,
  triggerSessionTargets,
  triggerStartRepositories,
  triggers,
} = tenantSchema;

export const TARGETS_PER_SESSION = 10;
export const TARGETS_PER_TENANT = 50;

export abstract class TenantTriggers extends TenantWebhooks {
  private scheduleAlarmDirty = false;

  protected override appendEvent(event: NewTenantEvent, now: number): number {
    if (
      event.event === "SessionArchived" ||
      ((event.event === "SessionStopped" || event.event === "SubscriptionEnded") &&
        this.stoppedForGood(event.sessionId))
    ) {
      this.retireTargets(event.sessionId);
    }
    return super.appendEvent(event, now);
  }

  private stoppedForGood(sessionId: string): boolean {
    const { subscriptions, subscriptionEnds } = tenantSchema;
    const db = this.db();
    const ofSession = eq(subscriptions.sessionId, sessionId);
    const ended = eq(subscriptionEnds.subscriptionId, subscriptions.subscriptionId);
    return (
      db
        .select({ sessionId: sessions.sessionId })
        .from(sessions)
        .where(
          and(
            eq(sessions.sessionId, sessionId),
            eq(sessions.state, "Stopped"),
            exists(
              db
                .select({ subscriptionId: subscriptions.subscriptionId })
                .from(subscriptions)
                .innerJoin(subscriptionEnds, ended)
                .where(ofSession),
            ),
            notExists(
              db
                .select({ subscriptionId: subscriptions.subscriptionId })
                .from(subscriptions)
                .leftJoin(subscriptionEnds, ended)
                .where(and(ofSession, isNull(subscriptionEnds.subscriptionId))),
            ),
          ),
        )
        .get() !== undefined
    );
  }

  private retireTargets(sessionId: string): void {
    const db = this.db();
    const deleted = db
      .delete(triggers)
      .where(
        inArray(
          triggers.triggerId,
          db
            .select({ triggerId: triggerSessionTargets.triggerId })
            .from(triggerSessionTargets)
            .where(eq(triggerSessionTargets.sessionId, sessionId)),
        ),
      )
      .returning({ source: triggers.source })
      .all();
    if (deleted.some(({ source }) => source === "Schedule")) this.scheduleAlarmDirty = true;
  }

  protected takeScheduleAlarmDirty(): boolean {
    const dirty = this.scheduleAlarmDirty;
    this.scheduleAlarmDirty = false;
    return dirty;
  }

  protected override turnSettled(settled: TurnSettled, now: number): void {
    super.turnSettled(settled, now);
    this.scheduleTurnSettled(settled, now);
  }

  private triggerRows(triggerId?: string): TriggerRow[] {
    const db = this.db();
    const byTrigger = (column: SQLiteColumn) => eq(column, triggers.triggerId);
    const rows = db
      .select({
        trigger_id: triggers.triggerId,
        name: triggers.name,
        source: triggers.source,
        event: triggerGithubEvents.event,
        cron_expression: triggerCronSchedules.expression,
        cron_time_zone: triggerCronSchedules.timeZone,
        at: triggerAtSchedules.at,
        repository: triggerStartRepositories.repository,
        handover_session_id: triggerHandovers.sessionId,
        due_at: triggerScheduleDues.dueAt,
        paused_at: triggerSchedulePauses.pausedAt,
        last_run_due_at: triggerScheduleLastRuns.dueAt,
        last_run_fired_at: triggerScheduleLastRuns.firedAt,
        persona_id: triggers.personaId,
        model: triggers.model,
        prompt: triggers.prompt,
        principal_id: triggers.principalId,
        created_at: triggers.createdAt,
        updated_at: triggers.updatedAt,
      })
      .from(triggers)
      .leftJoin(triggerGithubEvents, byTrigger(triggerGithubEvents.triggerId))
      .leftJoin(triggerCronSchedules, byTrigger(triggerCronSchedules.triggerId))
      .leftJoin(triggerAtSchedules, byTrigger(triggerAtSchedules.triggerId))
      .leftJoin(triggerStartRepositories, byTrigger(triggerStartRepositories.triggerId))
      .leftJoin(triggerHandovers, byTrigger(triggerHandovers.triggerId))
      .leftJoin(triggerScheduleDues, byTrigger(triggerScheduleDues.triggerId))
      .leftJoin(triggerSchedulePauses, byTrigger(triggerSchedulePauses.triggerId))
      .leftJoin(triggerScheduleLastRuns, byTrigger(triggerScheduleLastRuns.triggerId))
      .where(triggerId === undefined ? undefined : eq(triggers.triggerId, triggerId))
      .orderBy(triggers.createdAt, triggers.triggerId)
      .all();
    const conditions = new Map<string, ConditionRow[]>();
    const held = db
      .select()
      .from(triggerConditions)
      .where(triggerId === undefined ? undefined : eq(triggerConditions.triggerId, triggerId))
      .orderBy(triggerConditions.position, triggerConditions.value)
      .all();
    for (const { triggerId: owner, ...row } of held) {
      const owned = conditions.get(owner) ?? [];
      conditions.set(owner, owned);
      owned.push(row);
    }
    return rows.map((row) => ({ ...row, conditions: conditions.get(row.trigger_id) ?? [] }));
  }

  protected listTriggers(tenantId: string): Trigger[] {
    const targets = new Map(
      this.db()
        .select()
        .from(triggerSessionTargets)
        .all()
        .map((target) => [target.triggerId, target.sessionId]),
    );
    return this.triggerRows().map((row) => toTrigger(tenantId, row, targets.get(row.trigger_id)));
  }

  protected getTrigger(tenantId: string, triggerId: string): Trigger | null {
    const [row] = this.triggerRows(triggerId);
    if (row === undefined) return null;
    const target = this.db()
      .select({ sessionId: triggerSessionTargets.sessionId })
      .from(triggerSessionTargets)
      .where(eq(triggerSessionTargets.triggerId, triggerId))
      .get();
    return toTrigger(tenantId, row, target?.sessionId);
  }

  protected pauseTrigger(tenantId: string, triggerId: string, now: number): Trigger | null {
    return this.changeSchedule(tenantId, triggerId, now, true);
  }

  protected resumeTrigger(tenantId: string, triggerId: string, now: number): Trigger | null {
    return this.changeSchedule(tenantId, triggerId, now, false);
  }

  private changeSchedule(tenantId: string, triggerId: string, now: number, pause: boolean): Trigger | null {
    const current = this.getTrigger(tenantId, triggerId);
    if (current === null) return null;
    const { source } = current;
    if (source.kind !== "Schedule") return current;
    if ((pause && source.state.kind === "Paused") || (!pause && source.state.kind === "Armed")) return current;
    const db = this.db();
    const dueAt = pause ? null : nextScheduleDue(source.when, now);
    this.ctx.storage.transactionSync(() => {
      db.delete(tenantSchema.triggerScheduleFailures)
        .where(eq(tenantSchema.triggerScheduleFailures.triggerId, triggerId))
        .run();
      if (pause) {
        db.delete(tenantSchema.triggerScheduleDues)
          .where(eq(tenantSchema.triggerScheduleDues.triggerId, triggerId))
          .run();
        db.insert(tenantSchema.triggerSchedulePauses).values({ triggerId, pausedAt: now }).run();
      } else {
        db.delete(tenantSchema.triggerSchedulePauses)
          .where(eq(tenantSchema.triggerSchedulePauses.triggerId, triggerId))
          .run();
        if (dueAt !== null) db.insert(tenantSchema.triggerScheduleDues).values({ triggerId, dueAt }).run();
      }
      db.update(tenantSchema.triggers)
        .set({ updatedAt: sql`MAX(${now}, ${tenantSchema.triggers.updatedAt} + 1)` })
        .where(eq(tenantSchema.triggers.triggerId, triggerId))
        .run();
    });
    return this.presentTrigger(tenantId, triggerId);
  }

  private db(): DurableDb<typeof tenantSchema> {
    return durableDb(this.ctx.storage, tenantSchema);
  }

  protected createTrigger(
    tenantId: string,
    create: TriggerCreate,
    principalId: string,
    now: number,
    caller: TenantInput<"createTrigger">["caller"],
  ): Created {
    if (!this.personaHeld(create.personaId)) return { kind: "PersonaNotFound" };
    const { sessionId, handover } = create;
    if (handover !== undefined) {
      const held = this.db()
        .select({ sessionId: sessions.sessionId })
        .from(sessions)
        .where(eq(sessions.sessionId, handover.sessionId))
        .get();
      if (held === undefined) return { kind: "NotFound" };
    }
    if (sessionId !== undefined) {
      const refused = this.targetRefused(sessionId, create);
      if (refused !== null) return refused;
    }
    if (this.triggerNameTaken(create.name, null)) return { kind: "NameTaken" };
    const triggerId = newId();
    this.ctx.storage.transactionSync(() => {
      this.insertTrigger(triggerId, create, principalId, now);
      if (sessionId !== undefined) this.db().insert(triggerSessionTargets).values({ triggerId, sessionId }).run();
      if (sessionId !== undefined && caller.kind === "Turn") {
        this.db().insert(tenantSchema.triggerArmers).values({ triggerId, sessionId: caller.sessionId }).run();
      }
    });
    return { kind: "Created", trigger: this.presentTrigger(tenantId, triggerId) };
  }

  private targetRefused(sessionId: string, create: TriggerCreate): Exclude<Created, { kind: "Created" }> | null {
    const db = this.db();
    const session = db
      .select({ state: sessions.state, personaId: sessions.personaId, model: sessions.model })
      .from(sessions)
      .where(eq(sessions.sessionId, sessionId))
      .get();
    if (session === undefined) return { kind: "NotFound" };
    if (session.state === "Archived") return { kind: "Archived" };
    if (session.state === "Failed") return { kind: "Failed" };
    if (session.personaId !== create.personaId || session.model !== create.model) {
      return { kind: "SessionMismatch", personaId: session.personaId, model: session.model };
    }
    if (create.source.kind === "Schedule") return null;
    const held = (where: SQL | undefined): number =>
      db
        .select({ held: count() })
        .from(triggerSessionTargets)
        .innerJoin(tenantSchema.triggers, eq(tenantSchema.triggers.triggerId, triggerSessionTargets.triggerId))
        .where(where)
        .get()?.held ?? 0;
    const githubHeld = ne(tenantSchema.triggers.source, "Schedule");
    if (held(and(eq(triggerSessionTargets.sessionId, sessionId), githubHeld)) >= TARGETS_PER_SESSION) {
      return { kind: "LimitReached", scope: "Session" };
    }
    if (held(githubHeld) >= TARGETS_PER_TENANT) return { kind: "LimitReached", scope: "Tenant" };
    return null;
  }

  protected updateTrigger(
    tenantId: string,
    triggerId: string,
    patch: TriggerPatch,
    principalId: string,
    now: number,
  ): Updated {
    const current = this.getTrigger(tenantId, triggerId);
    if (current === null) return { kind: "NotFound" };
    if (current.sessionId !== undefined || current.handover !== undefined) return { kind: "Targeted" };
    if (patch.personaId !== undefined && !this.personaHeld(patch.personaId)) return { kind: "PersonaNotFound" };
    if (patch.name !== undefined && this.triggerNameTaken(patch.name, triggerId)) return { kind: "NameTaken" };
    const writtenAt = Math.max(now, Date.now());
    this.ctx.storage.transactionSync(() =>
      this.replaceTrigger(
        triggerId,
        { ...current, ...patch },
        patch.source === undefined,
        current.source,
        principalId,
        writtenAt,
      ),
    );
    return { kind: "Updated", trigger: this.presentTrigger(tenantId, triggerId) };
  }

  protected deleteTrigger(triggerId: string): boolean {
    return this.removeTrigger(triggerId) !== undefined;
  }

  private removeTrigger(triggerId: string): { source: string } | undefined {
    return this.db()
      .delete(triggers)
      .where(eq(triggers.triggerId, triggerId))
      .returning({ source: triggers.source })
      .get();
  }

  protected deleteConfigTrigger(triggerId: string): TriggerRouteDelta {
    const removed = this.removeTrigger(triggerId);
    if (removed === undefined || removed.source === "Schedule") return null;
    return { kind: "Drop", triggerId };
  }

  private storedSourceKind(triggerId: string): string | undefined {
    return this.db().select({ source: triggers.source }).from(triggers).where(eq(triggers.triggerId, triggerId)).get()
      ?.source;
  }

  protected writeConfigTrigger(
    tenantId: string,
    triggerId: string | null,
    trigger: ConfigTrigger,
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
    const write = { ...fields, personaId: persona.personaId };
    if (triggerId === null) {
      const createdId = newId();
      this.insertTrigger(createdId, write, principalId, now);
      return write.source.kind === "Schedule"
        ? null
        : { kind: "Project", trigger: this.presentTrigger(tenantId, createdId) };
    }
    const previous = this.previousSource(tenantId, triggerId, trigger.name);
    this.replaceTrigger(triggerId, write, false, previous, principalId, now, true);
    const updated = this.presentTrigger(tenantId, triggerId);
    if (updated.source.kind !== "Schedule") return { kind: "Project", trigger: updated };
    if (previous.kind !== "Schedule") return { kind: "Drop", triggerId, updatedAt: updated.updatedAt };
    return null;
  }

  private previousSource(tenantId: string, triggerId: string, name: string): PreviousSource {
    const stored = this.storedSourceKind(triggerId);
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
  ): Promise<void> {
    const due = this.db()
      .select({ triggerId: triggerScheduleDues.triggerId, dueAt: triggerScheduleDues.dueAt })
      .from(triggerScheduleDues)
      .where(lte(triggerScheduleDues.dueAt, new Date(now).toISOString()))
      .orderBy(triggerScheduleDues.dueAt, triggerScheduleDues.triggerId)
      .all();
    for (const row of due) {
      const trigger = this.getTrigger(tenantId, row.triggerId);
      if (trigger === null || trigger.source.kind !== "Schedule") continue;
      const { source } = trigger;
      if (source.state.kind !== "Armed" || source.state.nextRunAt !== row.dueAt) continue;
      await this.fireSchedule(trigger, row.dueAt, now, check);
    }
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
    trigger: Trigger,
    deliveryId: string,
    now: number,
    check: (trigger: Trigger) => Outcome<HarnessCatalogEntry>,
  ): Promise<Fired> {
    const { source } = trigger;
    if (source.kind !== "Schedule") throw new Error(`trigger ${trigger.triggerId} is not a schedule`);
    const repeated = this.repeatedFire(trigger, deliveryId, now);
    if (repeated !== null) return repeated;
    if (trigger.sessionId === undefined && source.repository === undefined) {
      throw new Error(`schedule trigger ${trigger.triggerId} starts a session without a repository`);
    }
    return this.dispatch(trigger, deliveryId, trigger.prompt, source.repository, now, check);
  }

  private repeatedFire(trigger: Trigger, deliveryId: string, now: number): Fired | null {
    const { source } = trigger;
    if (source.kind !== "Schedule") {
      const sessionId = this.startedFor(trigger.triggerId, deliveryId);
      return sessionId === null ? null : { kind: "Repeated", sessionId };
    }
    return this.ctx.storage.transactionSync<Fired | null>(() => {
      const sessionId = this.startedFor(trigger.triggerId, deliveryId);
      const delivered = source.lastRun.kind === "Ran" && Date.parse(source.lastRun.dueAt) >= Date.parse(deliveryId);
      if (sessionId === null && !delivered) return null;
      this.consumeScheduleDue(trigger.triggerId, source, deliveryId, now, false);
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
  ): Promise<Fired> {
    const origin = { kind: "Trigger" as const, triggerId: trigger.triggerId, deliveryId };
    const tenantId = trigger.tenantId;
    if (trigger.sessionId !== undefined) {
      return this.sendTargeted(tenantId, trigger, trigger.sessionId, origin, basePrompt, now);
    }
    const checked = check(trigger);
    if (!checked.ok) return this.refuseFire(trigger, origin, refusalOf(checked), now);
    const entry = checked.value;
    if (repository === undefined) {
      throw new Error(`schedule trigger ${trigger.triggerId} starts a session without a repository`);
    }
    const handover = trigger.handover;
    const tags =
      handover === undefined
        ? []
        : this.db()
            .select({ tag: sessionTags.tag })
            .from(sessionTags)
            .where(eq(sessionTags.sessionId, handover.sessionId))
            .orderBy(sessionTags.tag)
            .all()
            .map((row) => row.tag);
    const prompt =
      handover === undefined
        ? basePrompt
        : `${basePrompt}\n\nTake over from session ${handover.sessionId}. Read the old session's transcript with tumpel_transcript_read.`;
    const session: StartInput = {
      principalId: trigger.principalId,
      startedBy: origin,
      harness: entry.harness,
      harnessVersion: entry.harnessVersion,
      endpoint: apiOriginOf(this.env),
      start: { personaId: trigger.personaId, repository, model: trigger.model, prompt, tags },
    };
    const begun =
      trigger.source.kind === "Schedule"
        ? await this.startSession(tenantId, session, now, this.scheduleClaim(trigger, deliveryId, now))
        : await this.begin(tenantId, { ...session, hosts: await this.hostRecords(tenantId) }, now);
    if (begun.kind === "NotFound") {
      const sessionId = this.startedFor(trigger.triggerId, deliveryId);
      return sessionId === null ? { kind: "NotFound" } : { kind: "Repeated", sessionId };
    }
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
  ): Promise<Fired> {
    let taken = false;
    const scheduleClaim =
      trigger.source.kind === "Schedule" ? this.scheduleClaim(trigger, origin.deliveryId, now) : null;
    const claim: Claim = () => {
      const session = this.db()
        .select({ state: sessions.state })
        .from(sessions)
        .where(eq(sessions.sessionId, sessionId))
        .get();
      if (session === undefined) return { kind: "NotFound" };
      if (scheduleClaim !== null) {
        const refused = scheduleClaim();
        taken = refused !== null;
        return refused;
      }
      taken = !this.deleteTrigger(trigger.triggerId);
      return taken ? { kind: "NotFound" } : null;
    };
    const caller = { kind: "Person" as const, principalId: trigger.principalId };
    const hosts = await this.hostRecords(tenantId);
    const record = (turnId: string): void => {
      if (trigger.source.kind !== "Schedule" || trigger.source.when.kind !== "Cron") return;
      this.db()
        .insert(tenantSchema.turnTriggerOrigins)
        .values({ turnId, triggerId: origin.triggerId, deliveryId: origin.deliveryId })
        .run();
    };
    const sent = await this.sendTurn(tenantId, sessionId, { prompt }, caller, hosts, now, claim, undefined, record);
    if (sent.kind === "Sent") return { kind: "Sent", sessionId, turnId: sent.turn.turnId };
    if (taken || this.getTrigger(tenantId, trigger.triggerId) === null) return { kind: "NotFound" };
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
    const recorded = this.ctx.storage.transactionSync(() => {
      const { triggerArmers } = tenantSchema;
      const db = this.db();
      const held = db
        .select({ armer: triggerArmers.sessionId })
        .from(triggers)
        .leftJoin(triggerArmers, eq(triggerArmers.triggerId, triggers.triggerId))
        .where(eq(triggers.triggerId, trigger.triggerId))
        .get();
      if (held === undefined) return false;
      if (
        trigger.source.kind === "Schedule" &&
        this.scheduleClaim(trigger, origin.deliveryId, now, remove)() !== null
      ) {
        return false;
      }
      if (remove && trigger.source.kind !== "Schedule" && !this.deleteTrigger(trigger.triggerId)) return false;
      const event = {
        event: "TriggerStartRefused",
        triggerId: origin.triggerId,
        deliveryId: origin.deliveryId,
        refusal,
      } satisfies NewTenantEvent;
      const eventId = this.appendEvent(event, now);
      if (held.armer !== null) this.deliverTriggerRefusal(held.armer, eventId, now);
      return true;
    });
    if (!recorded) return { kind: "NotFound" };
    return remove ? { kind: "Gone", refusal } : { kind: "Refused", refusal };
  }

  private scheduleClaim(trigger: Trigger, deliveryId: string, now: number, remove = false): Claim {
    const source = trigger.source.kind === "Schedule" ? trigger.source : null;
    if (source === null) throw new Error(`trigger ${trigger.triggerId} is not a schedule`);
    return () => {
      if (!this.consumeScheduleDue(trigger.triggerId, source, deliveryId, now, remove)) {
        return { kind: "NotFound" } as const;
      }
      if (remove || source.when.kind === "At") return null;
      this.db()
        .insert(triggerScheduleLastRuns)
        .values({ triggerId: trigger.triggerId, dueAt: deliveryId, firedAt: now })
        .onConflictDoUpdate({
          target: triggerScheduleLastRuns.triggerId,
          set: { dueAt: deliveryId, firedAt: now },
        })
        .run();
      return null;
    };
  }

  private consumeScheduleDue(
    triggerId: string,
    source: StoredSchedule,
    deliveryId: string,
    now: number,
    remove: boolean,
  ): boolean {
    const claimed = this.db()
      .delete(triggerScheduleDues)
      .where(and(eq(triggerScheduleDues.triggerId, triggerId), eq(triggerScheduleDues.dueAt, deliveryId)))
      .returning({ triggerId: triggerScheduleDues.triggerId })
      .get();
    if (claimed === undefined) return false;
    if (remove || source.when.kind === "At") {
      this.deleteTrigger(triggerId);
      return true;
    }
    this.db()
      .insert(triggerScheduleDues)
      .values({ triggerId, dueAt: nextScheduleDue(source.when, now) })
      .run();
    return true;
  }

  private startedFor(triggerId: string, deliveryId: string): string | null {
    const row = this.db()
      .select({ sessionId: sessionTriggerOrigins.sessionId })
      .from(sessionTriggerOrigins)
      .where(and(eq(sessionTriggerOrigins.triggerId, triggerId), eq(sessionTriggerOrigins.deliveryId, deliveryId)))
      .get();
    return row?.sessionId ?? null;
  }

  private personaHeld(personaId: string): boolean {
    const held = this.db()
      .select({ personaId: personas.personaId })
      .from(personas)
      .where(eq(personas.personaId, personaId))
      .get();
    return held !== undefined;
  }

  private triggerNameTaken(name: string, triggerId: string | null): boolean {
    const taken = this.db()
      .select({ triggerId: triggers.triggerId })
      .from(triggers)
      .where(and(eq(triggers.name, name), triggerId === null ? undefined : ne(triggers.triggerId, triggerId)))
      .get();
    return taken !== undefined;
  }

  private storedSource(trigger: TriggerCreate): GitHubSource | ScheduleSource {
    if (trigger.source.kind !== "GitHub" && trigger.source.kind !== "Schedule") {
      throw new Error(
        `the trigger store holds GitHub and Schedule sources, and trigger ${trigger.name} takes source ${trigger.source.kind}`,
      );
    }
    return trigger.source;
  }

  private insertTrigger(triggerId: string, trigger: TriggerCreate, principalId: string, now: number): void {
    const source = this.storedSource(trigger);
    this.db()
      .insert(triggers)
      .values({
        triggerId,
        name: trigger.name,
        source: source.kind,
        personaId: trigger.personaId,
        model: trigger.model,
        prompt: trigger.prompt,
        principalId,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    if (source.kind === "Schedule") {
      this.writeScheduleRows(triggerId, source, now);
      if (trigger.handover !== undefined) {
        this.db()
          .insert(tenantSchema.triggerHandovers)
          .values({ triggerId, sessionId: trigger.handover.sessionId })
          .run();
      }
      return;
    }
    this.db().insert(triggerGithubEvents).values({ triggerId, event: source.event }).run();
    this.writeConditions(triggerId, source.conditions);
  }

  private replaceTrigger(
    triggerId: string,
    trigger: TriggerCreate,
    metadataOnly: boolean,
    previous: PreviousSource,
    principalId: string,
    now: number,
    preservePause = false,
  ): void {
    const source = this.storedSource(trigger);
    const db = this.db();
    db.update(triggers)
      .set({
        name: trigger.name,
        source: source.kind,
        personaId: trigger.personaId,
        model: trigger.model,
        prompt: trigger.prompt,
        principalId,
        updatedAt: sql`MAX(${now}, ${triggers.updatedAt} + 1)`,
      })
      .where(eq(triggers.triggerId, triggerId))
      .run();
    if (metadataOnly) return;
    const keptPaused =
      preservePause && previous.kind === "Schedule" && previous.state.kind === "Paused" && source.kind === "Schedule";
    if (previous.kind === "Schedule") this.clearScheduleRows(triggerId, previous, keptPaused);
    if (source.kind === "GitHub") {
      if (previous.kind === "Schedule") {
        db.delete(tenantSchema.triggerScheduleLastRuns)
          .where(eq(tenantSchema.triggerScheduleLastRuns.triggerId, triggerId))
          .run();
      }
      db.insert(tenantSchema.triggerGithubEvents)
        .values({ triggerId, event: source.event })
        .onConflictDoUpdate({ target: tenantSchema.triggerGithubEvents.triggerId, set: { event: source.event } })
        .run();
      db.delete(triggerConditions).where(eq(triggerConditions.triggerId, triggerId)).run();
      this.writeConditions(triggerId, source.conditions);
      return;
    }
    if (previous.kind !== "Schedule") {
      db.delete(tenantSchema.triggerGithubEvents)
        .where(eq(tenantSchema.triggerGithubEvents.triggerId, triggerId))
        .run();
      db.delete(triggerConditions).where(eq(triggerConditions.triggerId, triggerId)).run();
    }
    this.writeScheduleRows(triggerId, source, now, !keptPaused);
  }

  private scheduleTurnSettled(settled: TurnSettled, now: number): void {
    const db = this.db();
    const folded = db
      .select({ turnId: tenantSchema.turnFolds.turnId })
      .from(tenantSchema.turnFolds)
      .where(eq(tenantSchema.turnFolds.headTurnId, settled.turnId));
    const turnOrigins = db
      .select({ triggerId: tenantSchema.turnTriggerOrigins.triggerId })
      .from(tenantSchema.turnTriggerOrigins)
      .where(
        or(
          eq(tenantSchema.turnTriggerOrigins.turnId, settled.turnId),
          inArray(tenantSchema.turnTriggerOrigins.turnId, folded),
        ),
      );
    const firstTurn = db
      .select({ turnId: tenantSchema.turns.turnId })
      .from(tenantSchema.turns)
      .where(eq(tenantSchema.turns.sessionId, settled.sessionId))
      .orderBy(tenantSchema.turns.createdAt, sql`rowid`)
      .limit(1);
    const sessionOrigins = db
      .select({ triggerId: tenantSchema.sessionTriggerOrigins.triggerId })
      .from(tenantSchema.sessionTriggerOrigins)
      .where(
        and(eq(tenantSchema.sessionTriggerOrigins.sessionId, settled.sessionId), eq(sql`${settled.turnId}`, firstTurn)),
      );
    const triggerIds = db
      .selectDistinct({ triggerId: tenantSchema.triggers.triggerId })
      .from(tenantSchema.triggers)
      .innerJoin(
        tenantSchema.triggerScheduleDues,
        eq(tenantSchema.triggerScheduleDues.triggerId, tenantSchema.triggers.triggerId),
      )
      .where(
        and(
          eq(tenantSchema.triggers.source, "Schedule"),
          or(
            inArray(tenantSchema.triggers.triggerId, turnOrigins),
            inArray(tenantSchema.triggers.triggerId, sessionOrigins),
          ),
        ),
      )
      .all()
      .map(({ triggerId }) => triggerId);
    if (triggerIds.length === 0) return;
    if (settled.kind === "Completed" || !settled.advancesStreak) {
      db.delete(tenantSchema.triggerScheduleFailures)
        .where(inArray(tenantSchema.triggerScheduleFailures.triggerId, triggerIds))
        .run();
      return;
    }
    for (const triggerId of triggerIds) {
      const previous = db
        .select({
          reason: tenantSchema.triggerScheduleFailures.reason,
          failureCount: tenantSchema.triggerScheduleFailures.failureCount,
        })
        .from(tenantSchema.triggerScheduleFailures)
        .where(eq(tenantSchema.triggerScheduleFailures.triggerId, triggerId))
        .get();
      const failureCount = previous?.reason === settled.reason ? previous.failureCount + 1 : 1;
      if (failureCount >= REPEATED_NON_TRANSIENT_FAILURE_LIMIT) {
        db.delete(tenantSchema.triggerScheduleFailures)
          .where(eq(tenantSchema.triggerScheduleFailures.triggerId, triggerId))
          .run();
        db.delete(tenantSchema.triggerScheduleDues)
          .where(eq(tenantSchema.triggerScheduleDues.triggerId, triggerId))
          .run();
        db.insert(tenantSchema.triggerSchedulePauses).values({ triggerId, pausedAt: now }).onConflictDoNothing().run();
        db.update(tenantSchema.triggers)
          .set({ updatedAt: sql`MAX(${now}, ${tenantSchema.triggers.updatedAt} + 1)` })
          .where(eq(tenantSchema.triggers.triggerId, triggerId))
          .run();
        this.scheduleAlarmDirty = true;
        this.appendEvent(
          {
            event: "TriggerStartRefused",
            triggerId,
            deliveryId: settled.turnId,
            refusal: triggerFailureRefusal(settled.reason, settled.turnId, settled.detail),
          },
          now,
        );
        continue;
      }
      db.insert(tenantSchema.triggerScheduleFailures)
        .values({ triggerId, reason: settled.reason, failureCount, updatedAt: now })
        .onConflictDoUpdate({
          target: tenantSchema.triggerScheduleFailures.triggerId,
          set: { reason: settled.reason, failureCount, updatedAt: now },
        })
        .run();
    }
  }

  private clearScheduleRows(triggerId: string, previous: StoredSchedule, keepPause = false): void {
    const db = this.db();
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
      db.insert(tenantSchema.triggerScheduleDues)
        .values({ triggerId, dueAt: nextScheduleDue(when, now) })
        .run();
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

  private presentTrigger(tenantId: string, triggerId: string): Trigger {
    const trigger = this.getTrigger(tenantId, triggerId);
    if (trigger === null) throw new Error(`trigger ${triggerId} vanished while it was read back`);
    return trigger;
  }
}
