import {
  type ArbiterCreateSchema,
  ArbiterSchema,
  type RequestCallerSchema,
  type RulingListQuerySchema,
  RulingMetadataSchema,
} from "@tumpel/schemas";
import { and, count, desc, eq, type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import { durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { unseal } from "./envelope.ts";
import { newId } from "./id.ts";
import { keyset, NAMED_ORDER, orderedBy, PAGE_LIMIT, pageOf, searched } from "./paging.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import { TenantCrews } from "./tenant-crews.ts";
import { sealContext } from "./tenant-sessions.ts";
import { uniquely } from "./unique-write.ts";

export type Arbiter = z.infer<typeof ArbiterSchema>;
type ArbiterWrite = z.infer<typeof ArbiterCreateSchema>;
type RequestCaller = z.infer<typeof RequestCallerSchema>;
type SecretSetRefusal = { kind: "SecretSetNotFound" } | { kind: "SecretSetNotOwned" };
export type ArbiterWritten =
  | { kind: "Written"; arbiter: Arbiter }
  | { kind: "NotFound" }
  | { kind: "NameTaken" }
  | SecretSetRefusal;
export type ArbiterDeleted = { kind: "Deleted" } | { kind: "NotFound" } | { kind: "InCrew"; crews: string[] };
export type ArbiterKey =
  | { kind: "Found"; arbiter: Arbiter; key: string }
  | { kind: "NotFound" }
  | { kind: "CredentialMissing"; arbiter: Arbiter; secretSetName: string };
type RulingRecord = TenantInput<"recordRuling">["ruling"];
type RulingMetadata = z.infer<typeof RulingMetadataSchema>;
type RulingFilter = z.infer<typeof RulingListQuerySchema>;
export type RulingFound = { ruling: RulingMetadata; arbiterModel: string; documentKey: string };

const callerOf = (principalId: string | null, sessionId: string | null, turnId: string | null): unknown =>
  sessionId === null ? { kind: "Person", principalId } : { kind: "Turn", sessionId, turnId };

type OutcomeWrite = TenantInput<"recordRulingOutcome">["outcome"];
type RecordedOutcome = Extract<RulingMetadata["outcome"], { kind: "Recorded" }>;

const callerKey = (caller: RequestCaller): string =>
  caller.kind === "Turn" ? `Turn:${caller.sessionId}:${caller.turnId}` : `Person:${caller.principalId}`;
const outcomeKey = ({ verdict, result, note }: OutcomeWrite): string =>
  JSON.stringify([verdict.verdict, verdict.verdict === "Overruled" ? verdict.chosenKey : null, result, note]);
const sameOutcome = (current: RecordedOutcome, caller: RequestCaller, outcome: OutcomeWrite): boolean =>
  callerKey(current.recordedBy) === callerKey(caller) && outcomeKey(current) === outcomeKey(outcome);

type RulingRow = ReturnType<TenantArbiters["selectRulings"]>[number];

const toRulingMetadata = (tenantId: string, row: RulingRow): RulingMetadata =>
  RulingMetadataSchema.parse({
    rulingId: row.rulingId,
    tenantId,
    arbiterId: row.arbiterId,
    provider: row.provider,
    model: row.model,
    caller: callerOf(row.principalId, row.sessionId, row.turnId),
    question: row.question,
    pick: row.pick,
    confidence: row.confidence,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cost:
      row.costMicroUsd === null
        ? { costBasis: "NotReported" }
        : { costBasis: "Billed", costMicroUsd: row.costMicroUsd },
    latencyMilliseconds: row.latencyMilliseconds,
    outcome:
      row.verdict === null
        ? { kind: "Pending" }
        : {
            kind: "Recorded",
            verdict:
              row.verdict === "Overruled"
                ? { verdict: row.verdict, chosenKey: row.chosenKey }
                : { verdict: row.verdict },
            result: row.result,
            note: row.note,
            recordedBy: callerOf(row.recordedByPrincipalId, row.outcomeSessionId, row.outcomeTurnId),
            recordedAt: row.recordedAt === null ? null : new Date(row.recordedAt).toISOString(),
          },
    createdAt: row.createdAt,
  });

const {
  arbiters,
  personaSecretSets,
  rulingArbiterModels,
  rulingCosts,
  rulingOutcomes,
  rulingOutcomeTurnCallers,
  rulingOverrules,
  rulingTurnCallers,
  rulings,
  secretCredentials,
  secretSets,
  secretValues,
} = tenantSchema;

export abstract class TenantArbiters extends TenantCrews {
  protected allArbiters(tenantId: string): Arbiter[] {
    return durableDb(this.ctx.storage, tenantSchema)
      .select()
      .from(arbiters)
      .where(eq(arbiters.tenantId, tenantId))
      .orderBy(arbiters.name)
      .all()
      .map((row) => ArbiterSchema.parse(row));
  }

  protected listArbiters({
    tenantId,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
    provider,
    withTotal,
  }: TenantInput<"listArbiters">): TenantResult<"listArbiters"> {
    const field = orderedBy(order, { ...NAMED_ORDER, Provider: "provider", Model: "model" });
    const page = keyset(order, arbiters[field], arbiters.arbiterId, after);
    const matches = and(
      eq(arbiters.tenantId, tenantId),
      searched(search, arbiters.name, arbiters.model),
      provider === undefined ? undefined : eq(arbiters.provider, provider),
    );
    const db = durableDb(this.ctx.storage, tenantSchema);
    const rows = db
      .select()
      .from(arbiters)
      .where(and(matches, page.where))
      .orderBy(...page.orderBy)
      .limit(limit + 1)
      .all();
    const { items, nextCursor } = pageOf(
      rows,
      limit,
      order,
      (row) => ({ id: row.arbiterId, key: row[field] }),
      (row) => ArbiterSchema.parse(row),
    );
    const total = withTotal ? db.select({ total: count() }).from(arbiters).where(matches).get()?.total : undefined;
    return { arbiters: items, nextCursor, total };
  }

  protected getArbiter(tenantId: string, arbiterId: string): Arbiter | null {
    const row = durableDb(this.ctx.storage, tenantSchema)
      .select()
      .from(arbiters)
      .where(and(eq(arbiters.tenantId, tenantId), eq(arbiters.arbiterId, arbiterId)))
      .get();
    return row === undefined ? null : ArbiterSchema.parse(row);
  }

  private secretSetRefusal(caller: RequestCaller, secretSetId: string): SecretSetRefusal | null {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const set = db
      .select({ secretSetId: secretSets.secretSetId })
      .from(secretSets)
      .where(eq(secretSets.secretSetId, secretSetId))
      .get();
    if (set === undefined) return { kind: "SecretSetNotFound" };
    if (caller.kind !== "Turn") return null;
    const session = this.records.session(caller.sessionId);
    if (session === null) return { kind: "SecretSetNotOwned" };
    const owned = db
      .select({ secretSetId: personaSecretSets.secretSetId })
      .from(personaSecretSets)
      .where(and(eq(personaSecretSets.personaId, session.personaId), eq(personaSecretSets.secretSetId, secretSetId)))
      .get();
    return owned === undefined ? { kind: "SecretSetNotOwned" } : null;
  }

  private arbiterWritten(tenantId: string, arbiterId: string): ArbiterWritten {
    const arbiter = this.getArbiter(tenantId, arbiterId);
    if (arbiter === null) throw new Error(`arbiter ${arbiterId} was written and then not found`);
    return { kind: "Written", arbiter };
  }

  protected insertArbiter(tenantId: string, arbiterId: string, arbiter: ArbiterWrite, now: number): void {
    durableDb(this.ctx.storage, tenantSchema)
      .insert(arbiters)
      .values({ ...arbiter, arbiterId, tenantId, createdAt: now, updatedAt: now })
      .run();
  }

  protected editArbiter(tenantId: string, arbiterId: string, arbiter: ArbiterWrite, now: number): void {
    durableDb(this.ctx.storage, tenantSchema)
      .update(arbiters)
      .set({ ...arbiter, updatedAt: now })
      .where(and(eq(arbiters.tenantId, tenantId), eq(arbiters.arbiterId, arbiterId)))
      .run();
  }

  protected createArbiter(tenantId: string, caller: RequestCaller, arbiter: ArbiterWrite, now: number): ArbiterWritten {
    const arbiterId = newId();
    const written = uniquely(() =>
      this.records.transaction(() => {
        const refused = this.secretSetRefusal(caller, arbiter.secretSetId);
        if (refused !== null) return refused;
        this.insertArbiter(tenantId, arbiterId, arbiter, now);
        return this.arbiterWritten(tenantId, arbiterId);
      }),
    );
    return written.ok ? written.value : { kind: "NameTaken" };
  }

  protected updateArbiter(
    tenantId: string,
    arbiterId: string,
    caller: RequestCaller,
    arbiter: ArbiterWrite,
    now: number,
  ): ArbiterWritten {
    const written = uniquely(() =>
      this.records.transaction(() => {
        const current = this.getArbiter(tenantId, arbiterId);
        if (current === null) return { kind: "NotFound" as const };
        const refused = this.secretSetRefusal(caller, arbiter.secretSetId);
        if (refused !== null) return refused;
        this.editArbiter(tenantId, arbiterId, arbiter, now);
        return this.arbiterWritten(tenantId, arbiterId);
      }),
    );
    return written.ok ? written.value : { kind: "NameTaken" };
  }

  protected deleteArbiter(tenantId: string, arbiterId: string): ArbiterDeleted {
    const crews = this.crewsNaming(arbiterId);
    if (crews.length > 0) return { kind: "InCrew", crews };
    const deleted = durableDb(this.ctx.storage, tenantSchema)
      .delete(arbiters)
      .where(and(eq(arbiters.tenantId, tenantId), eq(arbiters.arbiterId, arbiterId)))
      .returning({ arbiterId: arbiters.arbiterId })
      .all();
    return deleted.length > 0 ? { kind: "Deleted" } : { kind: "NotFound" };
  }

  protected arbitersNaming(secretSetId: string, moved: ReadonlySet<string> = new Set()): string[] {
    return durableDb(this.ctx.storage, tenantSchema)
      .select({ arbiterId: arbiters.arbiterId, name: arbiters.name })
      .from(arbiters)
      .where(eq(arbiters.secretSetId, secretSetId))
      .orderBy(arbiters.name)
      .all()
      .filter(({ arbiterId }) => !moved.has(arbiterId))
      .map(({ name }) => name);
  }

  protected async arbiterKey(tenantId: string, arbiterId: string): Promise<ArbiterKey> {
    const arbiter = this.getArbiter(tenantId, arbiterId);
    if (arbiter === null) return { kind: "NotFound" };
    const db = durableDb(this.ctx.storage, tenantSchema);
    const member = db
      .select({ name: secretValues.name, sealed: secretValues.sealed })
      .from(secretValues)
      .innerJoin(
        secretCredentials,
        and(eq(secretCredentials.secretSetId, secretValues.secretSetId), eq(secretCredentials.name, secretValues.name)),
      )
      .where(
        and(
          eq(secretValues.secretSetId, arbiter.secretSetId),
          eq(secretValues.kind, "ApiKey"),
          eq(secretCredentials.provider, arbiter.provider),
        ),
      )
      .get();
    if (member === undefined) {
      const set = db
        .select({ name: secretSets.name })
        .from(secretSets)
        .where(eq(secretSets.secretSetId, arbiter.secretSetId))
        .get();
      if (set === undefined)
        throw new Error(`arbiter ${arbiterId} names secret set ${arbiter.secretSetId}, which is gone`);
      return { kind: "CredentialMissing", arbiter, secretSetName: set.name };
    }
    const key = await unseal(await this.dataKey(), member.sealed, sealContext(arbiter.secretSetId, member.name));
    return { kind: "Found", arbiter, key };
  }

  protected recordRuling(tenantId: string, ruling: RulingRecord): boolean {
    return this.records.transaction(() => {
      if (this.getArbiter(tenantId, ruling.arbiterId) === null) return false;
      const db = durableDb(this.ctx.storage, tenantSchema);
      const { rulingId, caller, cost, document } = ruling;
      db.insert(rulings)
        .values({
          rulingId,
          arbiterId: ruling.arbiterId,
          provider: ruling.provider,
          model: ruling.model,
          principalId: ruling.principalId,
          question: ruling.question,
          pick: ruling.pick,
          confidence: ruling.confidence,
          inputTokens: ruling.inputTokens,
          outputTokens: ruling.outputTokens,
          latencyMilliseconds: ruling.latencyMilliseconds,
          createdAt: ruling.createdAt,
          documentKey: document.key,
          documentDigest: document.digest,
          documentSize: document.size,
          isReady: Number(ruling.isReady),
        })
        .run();
      if (caller.kind === "Turn") {
        db.insert(rulingTurnCallers).values({ rulingId, sessionId: caller.sessionId, turnId: caller.turnId }).run();
      }
      db.insert(rulingArbiterModels).values({ rulingId, model: ruling.arbiterModel }).run();
      if (cost.costBasis === "Billed") {
        db.insert(rulingCosts).values({ rulingId, costMicroUsd: cost.costMicroUsd }).run();
      }
      return true;
    });
  }

  protected publishRuling(rulingId: string): boolean {
    const published = durableDb(this.ctx.storage, tenantSchema)
      .update(rulings)
      .set({ isReady: 1 })
      .where(eq(rulings.rulingId, rulingId))
      .returning({ rulingId: rulings.rulingId })
      .all();
    return published.length > 0;
  }

  private selectRulings(
    where: SQL | undefined,
    limit = 1,
    orderBy: SQL[] = [desc(rulings.createdAt), desc(rulings.rulingId)],
  ) {
    return durableDb(this.ctx.storage, tenantSchema)
      .select({
        rulingId: rulings.rulingId,
        arbiterId: rulings.arbiterId,
        provider: rulings.provider,
        model: rulings.model,
        principalId: rulings.principalId,
        question: rulings.question,
        pick: rulings.pick,
        confidence: rulings.confidence,
        inputTokens: rulings.inputTokens,
        outputTokens: rulings.outputTokens,
        latencyMilliseconds: rulings.latencyMilliseconds,
        documentKey: rulings.documentKey,
        createdAt: rulings.createdAt,
        arbiterModel: sql<string>`${rulingArbiterModels.model}`.as("arbiter_model"),
        sessionId: rulingTurnCallers.sessionId,
        turnId: rulingTurnCallers.turnId,
        costMicroUsd: rulingCosts.costMicroUsd,
        verdict: rulingOutcomes.verdict,
        result: rulingOutcomes.result,
        note: rulingOutcomes.note,
        recordedByPrincipalId: rulingOutcomes.recordedByPrincipalId,
        recordedAt: rulingOutcomes.recordedAt,
        chosenKey: rulingOverrules.chosenKey,
        outcomeSessionId: sql<string | null>`${rulingOutcomeTurnCallers.sessionId}`.as("outcome_session_id"),
        outcomeTurnId: sql<string | null>`${rulingOutcomeTurnCallers.turnId}`.as("outcome_turn_id"),
      })
      .from(rulings)
      .innerJoin(arbiters, eq(arbiters.arbiterId, rulings.arbiterId))
      .innerJoin(rulingArbiterModels, eq(rulingArbiterModels.rulingId, rulings.rulingId))
      .leftJoin(rulingTurnCallers, eq(rulingTurnCallers.rulingId, rulings.rulingId))
      .leftJoin(rulingCosts, eq(rulingCosts.rulingId, rulings.rulingId))
      .leftJoin(rulingOutcomes, eq(rulingOutcomes.rulingId, rulings.rulingId))
      .leftJoin(rulingOverrules, eq(rulingOverrules.rulingId, rulings.rulingId))
      .leftJoin(rulingOutcomeTurnCallers, eq(rulingOutcomeTurnCallers.rulingId, rulings.rulingId))
      .where(and(eq(rulings.isReady, 1), where))
      .orderBy(...orderBy)
      .limit(limit)
      .all();
  }

  protected listRulings(
    tenantId: string,
    { search, order = "CreatedDescending", limit = PAGE_LIMIT, after, arbiterId, sessionId }: RulingFilter,
  ): TenantResult<"listRulings"> {
    const page = keyset(order, rulings.createdAt, rulings.rulingId, after);
    const rows = this.selectRulings(
      and(
        eq(arbiters.tenantId, tenantId),
        searched(search, rulings.question, rulings.pick),
        arbiterId === undefined ? undefined : eq(rulings.arbiterId, arbiterId),
        sessionId === undefined ? undefined : eq(rulingTurnCallers.sessionId, sessionId),
        page.where,
      ),
      limit + 1,
      page.orderBy,
    );
    const { items, nextCursor } = pageOf(
      rows,
      limit,
      order,
      (row) => ({ id: row.rulingId, key: row.createdAt }),
      (row) => toRulingMetadata(tenantId, row),
    );
    return { rulings: items, nextCursor };
  }

  protected getRuling(tenantId: string, rulingId: string): RulingFound | null {
    const [row] = this.selectRulings(and(eq(arbiters.tenantId, tenantId), eq(rulings.rulingId, rulingId)));
    if (row === undefined) return null;
    return { ruling: toRulingMetadata(tenantId, row), arbiterModel: row.arbiterModel, documentKey: row.documentKey };
  }

  protected recordRulingOutcome({
    tenantId,
    rulingId,
    principalId,
    caller,
    outcome,
    now,
  }: TenantInput<"recordRulingOutcome">): { ruling: RulingMetadata; changed: boolean } | null {
    return this.records.transaction(() => {
      const current = this.getRuling(tenantId, rulingId)?.ruling;
      if (current === undefined) return null;
      if (current.outcome.kind === "Recorded" && sameOutcome(current.outcome, caller, outcome)) {
        return { ruling: current, changed: false };
      }
      const db = durableDb(this.ctx.storage, tenantSchema);
      const { verdict } = outcome;
      db.delete(rulingOutcomes).where(eq(rulingOutcomes.rulingId, rulingId)).run();
      db.insert(rulingOutcomes)
        .values({
          rulingId,
          verdict: verdict.verdict,
          result: outcome.result,
          note: outcome.note,
          recordedByPrincipalId: principalId,
          recordedAt: now,
        })
        .run();
      if (verdict.verdict === "Overruled") {
        db.insert(rulingOverrules).values({ rulingId, chosenKey: verdict.chosenKey }).run();
      }
      if (caller.kind === "Turn") {
        db.insert(rulingOutcomeTurnCallers)
          .values({ rulingId, sessionId: caller.sessionId, turnId: caller.turnId })
          .run();
      }
      const ruling = this.getRuling(tenantId, rulingId)?.ruling;
      if (ruling === undefined) throw new Error(`ruling ${rulingId} took an outcome and then was not found`);
      return { ruling, changed: true };
    });
  }
}
