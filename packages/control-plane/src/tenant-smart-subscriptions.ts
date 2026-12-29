import { HarnessSchema, SmartConditionSchema, type SmartSubscriptionSchema } from "@tumpel/schemas";
import { and, eq, exists, inArray, isNull, lte, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { JUDGED_QUESTION, unjudged } from "./judges.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import { TenantArbiters } from "./tenant-arbiters.ts";
import type { NewTenantEvent } from "./tenant-events.ts";
import type { TurnSettled } from "./tenant-sessions.ts";
import { carriesTags } from "./tenant-subscriptions.ts";
import { type Judgement, type JudgingFailed, NOTHING_TO_DO, type NothingToDo, type Verdicts } from "./work.ts";

type SmartSubscription = z.infer<typeof SmartSubscriptionSchema>;

const { judgementsDue, rulings, rulingTurnCallers, smartSubscriptions, turnRecords } = tenantSchema;
const IS_JUDGED = sql`instr(${rulings.question}, ${JUDGED_QUESTION}) = 1`;
const JUDGING_MS = 600_000;
const ConditionsSchema = z.array(SmartConditionSchema);

export abstract class TenantSmartSubscriptions extends TenantArbiters {
  private smartDb() {
    return durableDb(this.ctx.storage, tenantSchema);
  }

  private smartSubscription(sessionId: string): SmartSubscription | undefined {
    const row = this.smartDb()
      .select()
      .from(smartSubscriptions)
      .where(eq(smartSubscriptions.sessionId, sessionId))
      .get();
    return row === undefined ? undefined : { ...row, conditions: ConditionsSchema.parse(JSON.parse(row.conditions)) };
  }

  protected setSmartSubscription({
    tenantId,
    sessionId,
    foremanSessionId,
    conditions,
    now,
  }: TenantInput<"setSmartSubscription">): TenantResult<"setSmartSubscription">["set"] {
    const session = this.sessionOrStart(sessionId);
    if (session === null) return { kind: "NotFound" };
    if (session.details.origin?.sessionId !== foremanSessionId) return { kind: "NotStartedByCaller" };
    if (session.state === "Archived") return { kind: "Archived" };
    if (session.state === "Failed") return { kind: "Failed" };
    const tags = this.eventTags(sessionId);
    if (!this.activeSubscriptions(foremanSessionId).some((subscription) => carriesTags(subscription, tags)))
      return { kind: "OutsideCrew" };
    for (const condition of conditions)
      if (condition.judge === "Arbiter" && this.getArbiter(tenantId, condition.arbiterId) === null)
        return { kind: "ArbiterNotFound", arbiterId: condition.arbiterId };
    if (conditions.length === 0) {
      this.records.transaction(() => this.dropSmartSubscriptions(eq(smartSubscriptions.sessionId, sessionId)));
      return {
        kind: "Set",
        smartSubscription: { sessionId, foremanSessionId, conditions, createdAt: now, updatedAt: now },
      };
    }
    const changed = { conditions: JSON.stringify(conditions), updatedAt: now };
    const { createdAt } = this.smartDb()
      .insert(smartSubscriptions)
      .values({ sessionId, foremanSessionId, createdAt: now, ...changed })
      .onConflictDoUpdate({ target: smartSubscriptions.sessionId, set: changed })
      .returning({ createdAt: smartSubscriptions.createdAt })
      .get();
    return {
      kind: "Set",
      smartSubscription: { sessionId, foremanSessionId, conditions, createdAt, updatedAt: now },
    };
  }

  private dropSmartSubscriptions(where: SQL | undefined): void {
    const db = this.smartDb();
    const dropped = db
      .delete(smartSubscriptions)
      .where(where)
      .returning({ sessionId: smartSubscriptions.sessionId })
      .all();
    for (const { sessionId } of dropped) {
      const ofSession = db
        .select({ turnId: turnRecords.turnId })
        .from(turnRecords)
        .where(and(eq(turnRecords.turnId, judgementsDue.turnId), eq(turnRecords.sessionId, sessionId)));
      const pending = db
        .delete(judgementsDue)
        .where(exists(ofSession))
        .returning({ turnId: judgementsDue.turnId })
        .all();
      if (pending.length > 0) this.records.mayRest(sessionId);
    }
  }

  protected override appendEvent(event: NewTenantEvent, now: number): number {
    if (event.event === "SessionArchived")
      this.dropSmartSubscriptions(
        or(eq(smartSubscriptions.sessionId, event.sessionId), eq(smartSubscriptions.foremanSessionId, event.sessionId)),
      );
    return super.appendEvent(event, now);
  }

  protected override startEnded(sessionId: string, reason: "SessionArchived" | "SessionFailed", now: number): void {
    super.startEnded(sessionId, reason, now);
    if (reason === "SessionArchived") this.dropSmartSubscriptions(eq(smartSubscriptions.sessionId, sessionId));
  }

  protected override async deleteTexts(tenantId: string, sessionId: string): Promise<void> {
    await super.deleteTexts(tenantId, sessionId);
    const db = this.smartDb();
    const ofSession = db
      .select({ rulingId: rulingTurnCallers.rulingId })
      .from(rulingTurnCallers)
      .where(eq(rulingTurnCallers.sessionId, sessionId));
    const judged = and(inArray(rulings.rulingId, ofSession), IS_JUDGED);
    const documents = db.select({ documentKey: rulings.documentKey }).from(rulings).where(judged).all();
    await this.deleteObjects(documents.map(({ documentKey }) => documentKey));
    db.delete(rulings).where(judged).run();
  }

  protected override async readSessionView(input: TenantInput<"readSessionView">) {
    const view = await super.readSessionView(input);
    if (view === null) return null;
    const smartSubscription = this.smartSubscription(view.session.sessionId);
    return { ...view, ...(smartSubscription === undefined ? {} : { smartSubscription }) };
  }

  protected override goingOn(): Set<string> {
    const judged = this.smartDb()
      .select({ sessionId: turnRecords.sessionId })
      .from(judgementsDue)
      .innerJoin(turnRecords, eq(turnRecords.turnId, judgementsDue.turnId))
      .all();
    return new Set([...super.goingOn(), ...judged.map(({ sessionId }) => sessionId)]);
  }

  protected override turnSettled(settled: TurnSettled, now: number): void {
    super.turnSettled(settled, now);
    if (settled.kind !== "Completed") return;
    const { sessionId, turnId } = settled;
    const smart = this.smartSubscription(sessionId);
    if (smart === undefined) return;
    const tags = this.eventTags(sessionId);
    if (!this.records.openSubscriptions(smart.foremanSessionId).some((open) => carriesTags(open, tags))) return;
    this.smartDb()
      .insert(judgementsDue)
      .values({ turnId, dueAt: now + JUDGING_MS })
      .run();
    this.judgeSoon(turnId);
  }

  private judgeSoon(turnId: string): void {
    this.work.add(`judge/${turnId}`, { type: "JudgeTurn", turnId });
  }

  protected judgeAgain(now: number): void {
    const lost = this.smartDb()
      .update(judgementsDue)
      .set({ dueAt: now + JUDGING_MS })
      .where(lte(judgementsDue.dueAt, now))
      .returning()
      .all();
    for (const { turnId } of lost) this.judgeSoon(turnId);
  }

  protected judgementOf(turnId: string): Judgement | NothingToDo {
    if (!this.isDue(turnId)) return NOTHING_TO_DO;
    const turn = this.records.presentTurn(turnId);
    const { sessionId } = turn;
    const { harness, details, principalId } = this.records.presentSession(sessionId);
    const [first = turn] = this.records.turnHistory(sessionId, {
      from: details.newestTurnId,
      where: (each) => isNull(sql`json_extract(${each.details}, '$.previousTurnId')`),
      limit: 1,
    });
    const asked = [first, ...(first.turnId === turnId ? [] : [turn])].map((each) =>
      this.withFolded(each).map(({ prompt, details: { goal } }) => ({ prompt, goal })),
    );
    const { conditions } = this.judgesOf(sessionId);
    return { kind: "Judgement", sessionId, principalId, harness: HarnessSchema.parse(harness), conditions, asked };
  }

  private judgesOf(sessionId: string): SmartSubscription {
    const smart = this.smartSubscription(sessionId);
    if (smart === undefined) throw new Error(`session ${sessionId} is due a judgement, but it has no conditions`);
    return smart;
  }

  protected endJudging({ turnId, detail }: JudgingFailed): void {
    if (!this.isDue(turnId)) return;
    const { conditions } = this.judgesOf(this.records.presentTurn(turnId).sessionId);
    this.storeVerdicts({ turnId, verdicts: unjudged(conditions, detail) });
  }

  protected override recordRuling(tenantId: string, ruling: TenantInput<"recordRuling">["ruling"]): boolean {
    const { caller, question } = ruling;
    const isLate = question.startsWith(JUDGED_QUESTION) && caller.kind === "Turn" && !this.isDue(caller.turnId);
    return !isLate && super.recordRuling(tenantId, ruling);
  }

  protected override publishRuling(rulingId: string): boolean {
    const judged = this.smartDb()
      .select({ turnId: rulingTurnCallers.turnId })
      .from(rulings)
      .innerJoin(rulingTurnCallers, eq(rulingTurnCallers.rulingId, rulings.rulingId))
      .where(and(eq(rulings.rulingId, rulingId), IS_JUDGED))
      .get();
    return (judged === undefined || this.isDue(judged.turnId)) && super.publishRuling(rulingId);
  }

  private isDue(turnId: string): boolean {
    return this.smartDb().select().from(judgementsDue).where(eq(judgementsDue.turnId, turnId)).get() !== undefined;
  }

  protected storeVerdicts({ turnId, verdicts }: Verdicts): void {
    this.records.transaction(() => {
      const due = this.smartDb().delete(judgementsDue).where(eq(judgementsDue.turnId, turnId)).returning().all();
      if (due.length === 0) return;
      const { sessionId } = this.records.presentTurn(turnId);
      const { foremanSessionId } = this.judgesOf(sessionId);
      const atRest = this.atRest(sessionId);
      this.appendEvent({ event: "TurnJudged", sessionId, turnId, foremanSessionId, atRest, verdicts }, Date.now());
      this.records.mayRest(sessionId);
    });
  }
}
