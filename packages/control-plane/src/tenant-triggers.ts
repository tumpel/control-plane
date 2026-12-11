import {
  type ConfigTriggerSchema,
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
import { and, count, eq, inArray, lte, ne, type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import { boundedTo } from "./bounded-detail.ts";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import type { HarnessCatalogEntry } from "./harness-catalog.ts";
import type { Outcome } from "./hosts.ts";
import type { Refused } from "./http.ts";
import { newId } from "./id.ts";
import { placed, sendFailure, sessionNotFound } from "./sessions.ts";
import { apiOriginOf } from "./settings.ts";
import type { NewTenantEvent } from "./tenant-events.ts";
import { nextScheduleDue, type ScheduleWhen } from "./tenant-schedules.ts";
import type { Claim, NewSession } from "./tenant-sessions.ts";
import { TenantWebhooks } from "./tenant-webhooks.ts";
import { conditionRows, conditionsOf } from "./trigger-match.ts";
import {
  isNonTransientTurnFailure,
  REPEATED_NON_TRANSIENT_FAILURE_LIMIT,
  triggerFailureRefusal,
} from "./turn-failures.ts";

export type Trigger = z.infer<typeof TriggerSchema>;
type TriggerCreate = z.infer<typeof TriggerCreateSchema>;
type TriggerPatch = z.infer<typeof TriggerPatchSchema>;
type ConfigTrigger = z.infer<typeof ConfigTriggerSchema>;
type TriggerFired = z.infer<typeof TriggerFiredInputSchema>;
type TriggerStartRefusal = z.infer<typeof TriggerStartRefusalSchema>;
type Created = z.infer<typeof CreateTriggerResultSchema>["created"];
type Updated = z.infer<typeof UpdateTriggerResultSchema>["updated"];
type Fired = z.infer<typeof TriggerFiredResultSchema>["fired"];
type Matched = Extract<TriggerFired["fired"], { kind: "Matched" }>;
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
  conditions: string;
};

const TRIGGER_SELECT = `SELECT t.trigger_id, t.name, t.source, g.event AS event, c.expression AS cron_expression,
  c.time_zone AS cron_time_zone, a.at AS at, r.repository AS repository, h.session_id AS handover_session_id,
  d.due_at AS due_at, p.paused_at AS paused_at, l.due_at AS last_run_due_at, l.fired_at AS last_run_fired_at,
  t.persona_id, t.model, t.prompt, t.principal_id, t.created_at, t.updated_at,
  (SELECT json_group_array(json_object('position', position, 'field', field, 'value', value))
    FROM (SELECT position, field, value FROM trigger_conditions WHERE trigger_id = t.trigger_id ORDER BY position, value)) AS conditions
  FROM triggers AS t
  LEFT JOIN trigger_github_events AS g ON g.trigger_id = t.trigger_id
  LEFT JOIN trigger_cron_schedules AS c ON c.trigger_id = t.trigger_id
  LEFT JOIN trigger_at_schedules AS a ON a.trigger_id = t.trigger_id
  LEFT JOIN trigger_start_repositories AS r ON r.trigger_id = t.trigger_id
  LEFT JOIN trigger_handovers AS h ON h.trigger_id = t.trigger_id
  LEFT JOIN trigger_schedule_dues AS d ON d.trigger_id = t.trigger_id
  LEFT JOIN trigger_schedule_pauses AS p ON p.trigger_id = t.trigger_id
  LEFT JOIN trigger_schedule_last_runs AS l ON l.trigger_id = t.trigger_id`;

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
    source: { kind: "GitHub", event: row.event, conditions: conditionsOf(JSON.parse(row.conditions)) },
    personaId: row.persona_id,
    model: row.model,
    prompt: row.prompt,
    principalId: row.principal_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    sessionId,
  });
};

const { sessions, triggerSessionTargets } = tenantSchema;

export const TARGETS_PER_SESSION = 10;
export const TARGETS_PER_TENANT = 50;

export abstract class TenantTriggers extends TenantWebhooks {
  private scheduleAlarmDirty = false;

  protected takeScheduleAlarmDirty(): boolean {
    const dirty = this.scheduleAlarmDirty;
    this.scheduleAlarmDirty = false;
    return dirty;
  }

  protected override appendEvent(event: NewTenantEvent, now: number): number {
    const eventId = super.appendEvent(event, now);
    if (event.event === "TurnCompleted" || event.event === "TurnFailed") this.scheduleTurnSettled(event, now);
    return eventId;
  }

  protected listTriggers(tenantId: string): Trigger[] {
    const targets = new Map(
      this.db()
        .select()
        .from(triggerSessionTargets)
        .all()
        .map((target) => [target.triggerId, target.sessionId]),
    );
    return this.ctx.storage.sql
      .exec<TriggerRow>(`${TRIGGER_SELECT} ORDER BY t.created_at, t.trigger_id`)
      .toArray()
      .map((row) => toTrigger(tenantId, row, targets.get(row.trigger_id)));
  }

  protected getTrigger(tenantId: string, triggerId: string): Trigger | null {
    const [row] = this.ctx.storage.sql
      .exec<TriggerRow>(`${TRIGGER_SELECT} WHERE t.trigger_id = ?`, triggerId)
      .toArray();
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

  protected createTrigger(tenantId: string, create: TriggerCreate, principalId: string, now: number): Created {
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
    if (session.state === "Archived" || session.state === "Failed") return { kind: session.state };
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
    this.ctx.storage.transactionSync(() =>
      this.replaceTrigger(
        triggerId,
        { ...current, ...patch },
        patch.source === undefined,
        current.source,
        principalId,
        now,
      ),
    );
    return { kind: "Updated", trigger: this.presentTrigger(tenantId, triggerId) };
  }

  protected deleteTrigger(triggerId: string): boolean {
    return this.ctx.storage.sql.exec("DELETE FROM triggers WHERE trigger_id = ?", triggerId).rowsWritten > 0;
  }

  protected writeConfigTrigger(
    tenantId: string,
    triggerId: string | null,
    trigger: ConfigTrigger,
    principalId: string,
    now: number,
  ): void {
    const { personaName, ...fields } = trigger;
    const [persona] = this.ctx.storage.sql
      .exec<{ persona_id: string }>("SELECT persona_id FROM personas WHERE name = ?", personaName)
      .toArray();
    if (persona === undefined) {
      throw new Error(`trigger ${trigger.name} names persona ${personaName}, which the apply did not hold`);
    }
    const write = { ...fields, personaId: persona.persona_id };
    if (triggerId === null) {
      this.insertTrigger(newId(), write, principalId, now);
      return;
    }
    this.replaceTrigger(
      triggerId,
      write,
      false,
      this.previousSource(tenantId, triggerId, trigger.name),
      principalId,
      now,
    );
  }

  private previousSource(tenantId: string, triggerId: string, name: string): PreviousSource {
    const [stored] = this.ctx.storage.sql
      .exec<{ source: string }>("SELECT source FROM triggers WHERE trigger_id = ?", triggerId)
      .toArray();
    if (stored === undefined) throw new Error(`trigger ${name} vanished during the apply`);
    if (stored.source === "GitHub" || stored.source === "Connector") return { kind: stored.source };
    const current = this.getTrigger(tenantId, triggerId);
    if (current === null || current.source.kind !== "Schedule") {
      throw new Error(`trigger ${name} holds source ${stored.source}, which the apply cannot replace`);
    }
    return current.source;
  }

  protected async fireSchedules(
    tenantId: string,
    now: number,
    check: (trigger: Trigger) => Outcome<HarnessCatalogEntry>,
  ): Promise<boolean> {
    const due = this.db()
      .select({ triggerId: tenantSchema.triggerScheduleDues.triggerId, dueAt: tenantSchema.triggerScheduleDues.dueAt })
      .from(tenantSchema.triggerScheduleDues)
      .where(lte(tenantSchema.triggerScheduleDues.dueAt, new Date(now).toISOString()))
      .orderBy(tenantSchema.triggerScheduleDues.dueAt, tenantSchema.triggerScheduleDues.triggerId)
      .all();
    let fired = false;
    for (const { triggerId, dueAt } of due) {
      const trigger = this.getTrigger(tenantId, triggerId);
      if (trigger === null || trigger.source.kind !== "Schedule") continue;
      const { source } = trigger;
      if (source.state.kind !== "Armed" || source.state.nextRunAt !== dueAt) continue;
      const origin = { kind: "Trigger" as const, triggerId, deliveryId: dueAt };
      const repeated = this.startedFor(triggerId, dueAt);
      if (repeated !== null) continue;
      fired = true;
      if (trigger.sessionId !== undefined) {
        await this.sendTargeted(tenantId, trigger, trigger.sessionId, origin, trigger.prompt, now, dueAt);
        continue;
      }
      if (source.repository === undefined) {
        throw new Error(`schedule trigger ${triggerId} starts a session without its required repository`);
      }
      await this.startTrigger(
        tenantId,
        trigger,
        origin,
        { kind: "Matched", repository: source.repository, prompt: trigger.prompt },
        now,
        check,
        dueAt,
      );
    }
    return fired;
  }

  protected async triggerFired(
    input: TriggerFired,
    check: (trigger: Trigger) => Outcome<HarnessCatalogEntry>,
  ): Promise<Fired> {
    const { tenantId, triggerId, deliveryId, fired, now } = input;
    const origin = { kind: "Trigger" as const, triggerId, deliveryId };
    const trigger = this.getTrigger(tenantId, triggerId);
    if (trigger === null) return { kind: "NotFound" };
    const repeated = this.startedFor(triggerId, deliveryId);
    if (repeated !== null) return { kind: "Repeated", sessionId: repeated };
    if (fired.kind === "Refused") return this.refuseStart(trigger, origin, fired.refusal, now);
    if (trigger.sessionId !== undefined) {
      return this.sendTargeted(tenantId, trigger, trigger.sessionId, origin, fired.prompt, now);
    }
    return this.startTrigger(tenantId, trigger, origin, fired, now, check);
  }

  private async startTrigger(
    tenantId: string,
    trigger: Trigger,
    origin: Origin,
    fired: Matched,
    now: number,
    check: (trigger: Trigger) => Outcome<HarnessCatalogEntry>,
    dueAt?: string,
  ): Promise<Fired> {
    const checked = check(trigger);
    if (!checked.ok) return this.refuseStart(trigger, origin, refusalOf(checked), now, dueAt);
    const entry = checked.value;
    const { handover } = trigger;
    const tags =
      handover === undefined
        ? []
        : this.ctx.storage.sql
            .exec<{ tag: string }>("SELECT tag FROM session_tags WHERE session_id = ? ORDER BY tag", handover.sessionId)
            .toArray()
            .map((row) => row.tag);
    const prompt =
      handover === undefined
        ? fired.prompt
        : `${fired.prompt}\n\nThis session hands over from session ${handover.sessionId}; read its transcript with tumpel_transcript_read before continuing.`;
    const session: NewSession = {
      principalId: trigger.principalId,
      startedBy: origin,
      hosts: await this.hostRecords(tenantId),
      harness: entry.harness,
      harnessVersion: entry.harnessVersion,
      endpoint: apiOriginOf(this.env),
      start: {
        personaId: trigger.personaId,
        repository: fired.repository,
        model: trigger.model,
        prompt,
        tags,
      },
    };
    const record = (sessionId: string): void => {
      this.ctx.storage.sql.exec(
        "INSERT INTO session_trigger_origins (session_id, trigger_id, delivery_id) VALUES (?, ?, ?)",
        sessionId,
        origin.triggerId,
        origin.deliveryId,
      );
    };
    const begun =
      dueAt === undefined
        ? await this.begin(tenantId, session, now, record)
        : await this.begin(tenantId, session, now, record, () => this.claimSchedule(trigger, dueAt, now));
    if (begun.kind === "NotFound") return { kind: "NotFound" };
    const started = placed(begun, entry.harness);
    if (started.ok) return { kind: "Started", started: started.value };
    return this.refuseStart(trigger, origin, refusalOf(started), now, dueAt);
  }

  private claimSchedule(trigger: Trigger, dueAt: string, now: number): boolean {
    if (trigger.source.kind !== "Schedule") return false;
    const claimed = this.ctx.storage.sql.exec(
      "DELETE FROM trigger_schedule_dues WHERE trigger_id = ? AND due_at = ?",
      trigger.triggerId,
      dueAt,
    ).rowsWritten;
    if (claimed === 0) return false;
    if (trigger.source.when.kind === "At") return this.deleteTrigger(trigger.triggerId);
    const db = this.db();
    db.insert(tenantSchema.triggerScheduleLastRuns)
      .values({ triggerId: trigger.triggerId, dueAt, firedAt: now })
      .onConflictDoUpdate({
        target: tenantSchema.triggerScheduleLastRuns.triggerId,
        set: { dueAt, firedAt: now },
      })
      .run();
    db.insert(tenantSchema.triggerScheduleDues)
      .values({ triggerId: trigger.triggerId, dueAt: nextScheduleDue(trigger.source.when, now) })
      .run();
    return true;
  }

  private async sendTargeted(
    tenantId: string,
    trigger: Trigger,
    sessionId: string,
    origin: Origin,
    prompt: string,
    now: number,
    dueAt?: string,
  ): Promise<Fired> {
    let taken = false;
    const claim: Claim = () => {
      const session = this.db()
        .select({ state: sessions.state })
        .from(sessions)
        .where(eq(sessions.sessionId, sessionId))
        .get();
      if (session === undefined) return { kind: "NotFound" };
      taken = dueAt === undefined ? !this.deleteTrigger(trigger.triggerId) : !this.claimSchedule(trigger, dueAt, now);
      return taken ? { kind: "NotFound" } : null;
    };
    const caller = { kind: "Person" as const, principalId: trigger.principalId };
    const hosts = await this.hostRecords(tenantId);
    const sent = await this.sendTurn(tenantId, sessionId, { prompt }, caller, hosts, now, claim);
    if (sent.kind === "Sent") return { kind: "Sent", sessionId, turnId: sent.turn.turnId };
    if (taken) return { kind: "NotFound" };
    const session = await this.readSession(tenantId, sessionId);
    const refusal = refusalOf(
      session === null ? sessionNotFound(sessionId) : sendFailure(sent, sessionId, session, hosts),
    );
    if (sent.kind !== "NotFound" && sent.kind !== "Archived" && sent.kind !== "Failed") {
      return this.refuseStart(trigger, origin, refusal, now, dueAt);
    }
    const deleted = this.ctx.storage.transactionSync(() => {
      if (!this.deleteTrigger(trigger.triggerId)) return false;
      this.appendEvent(
        { event: "TriggerStartRefused", triggerId: origin.triggerId, deliveryId: origin.deliveryId, refusal },
        now,
      );
      return true;
    });
    return deleted ? { kind: "Gone", refusal } : { kind: "NotFound" };
  }

  private refuseStart(
    trigger: Trigger,
    origin: Origin,
    refusal: TriggerStartRefusal,
    now: number,
    dueAt?: string,
  ): Fired {
    if (dueAt === undefined) {
      this.appendEvent(
        { event: "TriggerStartRefused", triggerId: origin.triggerId, deliveryId: origin.deliveryId, refusal },
        now,
      );
      return { kind: "Refused", refusal };
    }
    const claimed = this.ctx.storage.transactionSync(() => {
      if (!this.claimSchedule(trigger, dueAt, now)) return false;
      this.appendEvent(
        { event: "TriggerStartRefused", triggerId: origin.triggerId, deliveryId: origin.deliveryId, refusal },
        now,
      );
      return true;
    });
    return claimed ? { kind: "Refused", refusal } : { kind: "NotFound" };
  }

  private startedFor(triggerId: string, deliveryId: string): string | null {
    const [row] = this.ctx.storage.sql
      .exec<{ session_id: string }>(
        "SELECT session_id FROM session_trigger_origins WHERE trigger_id = ? AND delivery_id = ?",
        triggerId,
        deliveryId,
      )
      .toArray();
    return row?.session_id ?? null;
  }

  private personaHeld(personaId: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM personas WHERE persona_id = ?", personaId).toArray().length > 0;
  }

  private triggerNameTaken(name: string, triggerId: string | null): boolean {
    return (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM triggers WHERE name = ? AND trigger_id IS NOT ?", name, triggerId)
        .toArray().length > 0
    );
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
    this.ctx.storage.sql.exec(
      `INSERT INTO triggers (trigger_id, name, source, persona_id, model, prompt, principal_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      triggerId,
      trigger.name,
      source.kind,
      trigger.personaId,
      trigger.model,
      trigger.prompt,
      principalId,
      now,
      now,
    );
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
    this.ctx.storage.sql.exec(
      "INSERT INTO trigger_github_events (trigger_id, event) VALUES (?, ?)",
      triggerId,
      source.event,
    );
    this.writeConditions(triggerId, source.conditions);
  }

  private replaceTrigger(
    triggerId: string,
    trigger: TriggerCreate,
    metadataOnly: boolean,
    previous: PreviousSource,
    principalId: string,
    now: number,
  ): void {
    const source = this.storedSource(trigger);
    this.ctx.storage.sql.exec(
      `UPDATE triggers SET name = ?, source = ?, persona_id = ?, model = ?, prompt = ?, principal_id = ?, updated_at = MAX(?, updated_at + 1)
      WHERE trigger_id = ?`,
      trigger.name,
      source.kind,
      trigger.personaId,
      trigger.model,
      trigger.prompt,
      principalId,
      now,
      triggerId,
    );
    if (metadataOnly) return;
    const db = this.db();
    if (previous.kind === "Schedule") this.clearScheduleRows(triggerId, previous);
    if (source.kind === "GitHub") {
      db.insert(tenantSchema.triggerGithubEvents)
        .values({ triggerId, event: source.event })
        .onConflictDoUpdate({ target: tenantSchema.triggerGithubEvents.triggerId, set: { event: source.event } })
        .run();
      this.ctx.storage.sql.exec("DELETE FROM trigger_conditions WHERE trigger_id = ?", triggerId);
      this.writeConditions(triggerId, source.conditions);
      return;
    }
    if (previous.kind !== "Schedule") {
      db.delete(tenantSchema.triggerGithubEvents)
        .where(eq(tenantSchema.triggerGithubEvents.triggerId, triggerId))
        .run();
      this.ctx.storage.sql.exec("DELETE FROM trigger_conditions WHERE trigger_id = ?", triggerId);
    }
    this.writeScheduleRows(triggerId, source, now);
  }

  private scheduleTurnSettled(
    event: Extract<NewTenantEvent, { event: "TurnCompleted" | "TurnFailed" }>,
    now: number,
  ): void {
    if (event.event === "TurnFailed" && event.reason === "Cancelled") return;
    const db = this.db();
    const targeted = db
      .select({ triggerId: tenantSchema.triggers.triggerId })
      .from(tenantSchema.triggerSessionTargets)
      .innerJoin(
        tenantSchema.triggers,
        eq(tenantSchema.triggers.triggerId, tenantSchema.triggerSessionTargets.triggerId),
      )
      .innerJoin(
        tenantSchema.triggerScheduleDues,
        eq(tenantSchema.triggerScheduleDues.triggerId, tenantSchema.triggers.triggerId),
      )
      .where(
        and(
          eq(tenantSchema.triggerSessionTargets.sessionId, event.sessionId),
          eq(tenantSchema.triggers.source, "Schedule"),
        ),
      )
      .all();
    const originated = db
      .select({ triggerId: tenantSchema.triggers.triggerId })
      .from(tenantSchema.sessionTriggerOrigins)
      .innerJoin(
        tenantSchema.triggers,
        eq(tenantSchema.triggers.triggerId, tenantSchema.sessionTriggerOrigins.triggerId),
      )
      .innerJoin(
        tenantSchema.triggerScheduleDues,
        eq(tenantSchema.triggerScheduleDues.triggerId, tenantSchema.triggers.triggerId),
      )
      .where(
        and(
          eq(tenantSchema.sessionTriggerOrigins.sessionId, event.sessionId),
          eq(tenantSchema.triggers.source, "Schedule"),
        ),
      )
      .all();
    const triggerIds = [...new Set([...targeted, ...originated].map(({ triggerId }) => triggerId))];
    if (triggerIds.length === 0) return;
    if (event.event === "TurnCompleted" || !isNonTransientTurnFailure(event.reason)) {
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
      const failureCount = previous?.reason === event.reason ? previous.failureCount + 1 : 1;
      if (failureCount >= REPEATED_NON_TRANSIENT_FAILURE_LIMIT) {
        db.delete(tenantSchema.triggerScheduleFailures)
          .where(eq(tenantSchema.triggerScheduleFailures.triggerId, triggerId))
          .run();
        db.delete(tenantSchema.triggerScheduleDues)
          .where(eq(tenantSchema.triggerScheduleDues.triggerId, triggerId))
          .run();
        db.insert(tenantSchema.triggerSchedulePauses).values({ triggerId, pausedAt: now }).onConflictDoNothing().run();
        db.insert(tenantSchema.triggerScheduleFailurePauses)
          .values({ triggerId, reason: event.reason, turnId: event.turnId })
          .onConflictDoUpdate({
            target: tenantSchema.triggerScheduleFailurePauses.triggerId,
            set: { reason: event.reason, turnId: event.turnId },
          })
          .run();
        db.update(tenantSchema.triggers)
          .set({ updatedAt: sql`MAX(${now}, ${tenantSchema.triggers.updatedAt} + 1)` })
          .where(eq(tenantSchema.triggers.triggerId, triggerId))
          .run();
        this.scheduleAlarmDirty = true;
        this.appendEvent(
          {
            event: "TriggerStartRefused",
            triggerId,
            deliveryId: event.turnId,
            refusal: triggerFailureRefusal(event.reason, event.turnId, event.detail),
          },
          now,
        );
        continue;
      }
      db.insert(tenantSchema.triggerScheduleFailures)
        .values({ triggerId, reason: event.reason, failureCount, updatedAt: now })
        .onConflictDoUpdate({
          target: tenantSchema.triggerScheduleFailures.triggerId,
          set: { reason: event.reason, failureCount, updatedAt: now },
        })
        .run();
    }
  }

  private clearScheduleRows(triggerId: string, previous: StoredSchedule): void {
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
    } else {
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

  private writeScheduleRows(triggerId: string, source: ScheduleSource, now: number): void {
    const db = this.db();
    const { when, repository } = source;
    if (when.kind === "Cron") {
      db.insert(tenantSchema.triggerCronSchedules)
        .values({ triggerId, expression: when.expression, timeZone: when.timeZone })
        .run();
    } else {
      db.insert(tenantSchema.triggerAtSchedules).values({ triggerId, at: when.at }).run();
    }
    db.insert(tenantSchema.triggerScheduleDues)
      .values({ triggerId, dueAt: nextScheduleDue(when, now) })
      .run();
    if (repository !== undefined) {
      db.insert(tenantSchema.triggerStartRepositories).values({ triggerId, repository }).run();
    }
  }

  private writeConditions(triggerId: string, conditions: GitHubSource["conditions"]): void {
    for (const row of conditionRows(conditions)) {
      this.ctx.storage.sql.exec(
        "INSERT INTO trigger_conditions (trigger_id, position, field, value) VALUES (?, ?, ?, ?)",
        triggerId,
        row.position,
        row.field,
        row.value,
      );
    }
  }

  private presentTrigger(tenantId: string, triggerId: string): Trigger {
    const trigger = this.getTrigger(tenantId, triggerId);
    if (trigger === null) throw new Error(`trigger ${triggerId} vanished while it was read back`);
    return trigger;
  }
}
