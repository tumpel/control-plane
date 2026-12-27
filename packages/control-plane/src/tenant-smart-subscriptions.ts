import { HarnessSchema, SmartConditionSchema, type SmartSubscriptionSchema } from "@tumpel/schemas";
import { and, eq, exists, inArray, isNull, lte, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { askArbiter, judgedRulingsPrefix, recordPoints } from "./arbiters.ts";
import { compactorOf } from "./compact.ts";
import { durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { type AskArbiter, type ConditionVerdict, JUDGED_QUESTION, type JudgedTurn, judge, unjudged } from "./judges.ts";
import { reportingRows } from "./operation-rows.ts";
import { settingsOf } from "./settings.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import { TenantArbiters } from "./tenant-arbiters.ts";
import type { NewTenantEvent } from "./tenant-events.ts";
import type { TurnRecord } from "./tenant-records.ts";
import type { TurnSettled } from "./tenant-sessions.ts";
import { carriesTags } from "./tenant-subscriptions.ts";
import { deleteTranscript, readEnd, transcriptPrefix } from "./transcript.ts";

type SmartSubscription = z.infer<typeof SmartSubscriptionSchema>;

const { judgementsDue, rulings, rulingTurnCallers, smartSubscriptions, turnRecords } = tenantSchema;
const JUDGED_TOO_LATE = "the judge did not answer in time, for example because Tumpel restarted while it judged";
const ConditionsSchema = z.array(SmartConditionSchema);

export abstract class TenantSmartSubscriptions extends TenantArbiters {
  private readonly turnsToJudge: string[] = [];

  protected abstract finish(): Promise<void>;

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
    const judged = and(inArray(rulings.rulingId, ofSession), sql`instr(${rulings.question}, ${JUDGED_QUESTION}) = 1`);
    const documents = db.select({ documentKey: rulings.documentKey }).from(rulings).where(judged).all();
    await this.deleteObjects(documents.map(({ documentKey }) => documentKey));
    await deleteTranscript(this.env.STORE, judgedRulingsPrefix(tenantId, sessionId));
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
      .values({ turnId, dueAt: now + 2 * settingsOf(this.env).arbiterCallSeconds * 1000 })
      .run();
    this.turnsToJudge.push(turnId);
  }

  protected endLateJudgements(now: number): void {
    const late = this.smartDb().select().from(judgementsDue).where(lte(judgementsDue.dueAt, now)).all();
    for (const { turnId } of late) {
      const { sessionId } = this.records.presentTurn(turnId);
      const smart = this.smartSubscription(sessionId);
      if (smart === undefined)
        throw new Error(`turn ${turnId} is due a judgement, but session ${sessionId} has no conditions`);
      this.storeVerdicts(turnId, sessionId, smart.foremanSessionId, unjudged(smart.conditions, JUDGED_TOO_LATE));
    }
  }

  protected takeTurnsToJudge(): string[] {
    return this.turnsToJudge.splice(0);
  }

  protected judgeTurns(tenantId: string, turnIds: readonly string[]): Promise<void> {
    return reportingRows(this.env, tenantId, { operation: "judgeTurns" }, async () => {
      await this.armAlarm();
      await Promise.all(turnIds.map((turnId) => this.judgeTurn(tenantId, turnId)));
    });
  }

  private async judgeTurn(tenantId: string, turnId: string): Promise<void> {
    const turn = this.records.presentTurn(turnId);
    const { sessionId } = turn;
    const smart = this.smartSubscription(sessionId);
    if (smart === undefined) return;
    const judged = this.judgedTurn(tenantId, turn);
    const ask = this.askingAs(tenantId, turn);
    const verdicts = await Promise.all(smart.conditions.map((condition) => judge(condition, judged, ask)));
    this.storeVerdicts(turnId, sessionId, smart.foremanSessionId, verdicts);
    await this.finish();
  }

  private isDue(turnId: string): boolean {
    return this.smartDb().select().from(judgementsDue).where(eq(judgementsDue.turnId, turnId)).get() !== undefined;
  }

  private storeVerdicts(
    turnId: string,
    sessionId: string,
    foremanSessionId: string,
    verdicts: ConditionVerdict[],
  ): void {
    this.records.transaction(() => {
      const due = this.smartDb().delete(judgementsDue).where(eq(judgementsDue.turnId, turnId)).returning().all();
      if (due.length === 0) return;
      const atRest = this.atRest(sessionId);
      this.appendEvent({ event: "TurnJudged", sessionId, turnId, foremanSessionId, atRest, verdicts }, Date.now());
      this.records.mayRest(sessionId);
    });
  }

  private async judgedTurn(tenantId: string, turn: TurnRecord): Promise<JudgedTurn> {
    const { sessionId, turnId, lineCount } = turn;
    const { harness, details } = this.records.presentSession(sessionId);
    const lastLineSeq = this.records.linesBefore(turn) + lineCount;
    const [first = turn] = this.records.turnHistory(sessionId, {
      from: details.newestTurnId,
      where: (each) => isNull(sql`json_extract(${each.details}, '$.previousTurnId')`),
      limit: 1,
    });
    const end = await readEnd(
      this.env.STORE,
      transcriptPrefix(tenantId, sessionId),
      compactorOf(HarnessSchema.parse(harness)),
      { turnId, lastLineSeq },
    );
    const asked = [first, ...(first.turnId === turnId ? [] : [turn])].map((each) =>
      this.withFolded(each).map(({ prompt, details: { goal } }) => ({ prompt, goal })),
    );
    return { asked, ...end };
  }

  private askingAs(tenantId: string, { sessionId, turnId }: TurnRecord): AskArbiter {
    const { principalId } = this.records.presentSession(sessionId);
    return (arbiterId, asked) =>
      askArbiter(
        this.env,
        {
          arbiterKey: () => this.arbiterKey(tenantId, arbiterId),
          recordRuling: (ruling) => this.isDue(turnId) && this.recordRuling(tenantId, ruling),
          recordPoints: (samples) => this.ctx.waitUntil(recordPoints(this.env, tenantId, samples)),
        },
        {
          tenantId,
          principalId,
          origin: { kind: "Turn", sessionId, turnId },
          arbiterId,
          documentPrefix: judgedRulingsPrefix(tenantId, sessionId),
          ...asked,
        },
      );
  }
}
