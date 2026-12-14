import {
  type ArbiterCreateSchema,
  ArbiterSchema,
  type RequestCallerSchema,
  type RulingListQuerySchema,
  RulingMetadataSchema,
} from "@tumpel/schemas";
import { and, eq } from "drizzle-orm";
import type { z } from "zod";
import { durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { unseal } from "./envelope.ts";
import { newId } from "./id.ts";
import type { TenantInput } from "./tenant-api.ts";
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

const RULING_PAGE = 100;

type RulingRow = {
  ruling_id: string;
  arbiter_id: string;
  provider: string;
  model: string;
  principal_id: string;
  question: string;
  pick: string;
  confidence: number;
  input_tokens: number;
  output_tokens: number;
  latency_milliseconds: number;
  document_key: string;
  created_at: number;
  arbiter_model: string;
  session_id: string | null;
  turn_id: string | null;
  cost_micro_usd: number | null;
  verdict: string | null;
  result: string | null;
  note: string | null;
  recorded_by_principal_id: string | null;
  recorded_at: number | null;
  chosen_key: string | null;
  outcome_session_id: string | null;
  outcome_turn_id: string | null;
};

const RULING_SELECT = `SELECT r.ruling_id, r.arbiter_id, r.provider, r.model, r.principal_id, r.question, r.pick, r.confidence,
    r.input_tokens, r.output_tokens, r.latency_milliseconds, r.document_key, r.created_at, a.model AS arbiter_model,
    tc.session_id, tc.turn_id, c.cost_micro_usd, o.verdict, o.result, o.note, o.recorded_by_principal_id, o.recorded_at,
    ov.chosen_key, oc.session_id AS outcome_session_id, oc.turn_id AS outcome_turn_id
  FROM rulings r JOIN arbiters a ON a.arbiter_id = r.arbiter_id
  LEFT JOIN ruling_turn_callers tc ON tc.ruling_id = r.ruling_id
  LEFT JOIN ruling_costs c ON c.ruling_id = r.ruling_id
  LEFT JOIN ruling_outcomes o ON o.ruling_id = r.ruling_id
  LEFT JOIN ruling_overrules ov ON ov.ruling_id = r.ruling_id
  LEFT JOIN ruling_outcome_turn_callers oc ON oc.ruling_id = r.ruling_id`;

const callerOf = (principalId: string | null, sessionId: string | null, turnId: string | null): unknown =>
  sessionId === null ? { kind: "Person", principalId } : { kind: "Turn", sessionId, turnId };

const toRulingMetadata = (tenantId: string, row: RulingRow): RulingMetadata =>
  RulingMetadataSchema.parse({
    rulingId: row.ruling_id,
    tenantId,
    arbiterId: row.arbiter_id,
    provider: row.provider,
    model: row.model,
    caller: callerOf(row.principal_id, row.session_id, row.turn_id),
    question: row.question,
    pick: row.pick,
    confidence: row.confidence,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cost:
      row.cost_micro_usd === null
        ? { costBasis: "NotReported" }
        : { costBasis: "Billed", costMicroUsd: row.cost_micro_usd },
    latencyMilliseconds: row.latency_milliseconds,
    outcome:
      row.verdict === null
        ? { kind: "Pending" }
        : {
            kind: "Recorded",
            verdict:
              row.verdict === "Overruled"
                ? { verdict: row.verdict, chosenKey: row.chosen_key }
                : { verdict: row.verdict },
            result: row.result,
            note: row.note,
            recordedBy: callerOf(row.recorded_by_principal_id, row.outcome_session_id, row.outcome_turn_id),
            recordedAt: row.recorded_at === null ? null : new Date(row.recorded_at).toISOString(),
          },
    createdAt: row.created_at,
  });

const {
  arbiters,
  personaSecretSets,
  rulingCosts,
  rulingOutcomes,
  rulingOutcomeTurnCallers,
  rulingOverrules,
  rulingTurnCallers,
  rulings,
  secretCredentials,
  secretSets,
  secretValues,
  sessions,
} = tenantSchema;

export abstract class TenantArbiters extends TenantCrews {
  protected listArbiters(tenantId: string): Arbiter[] {
    return durableDb(this.ctx.storage, tenantSchema)
      .select()
      .from(arbiters)
      .where(eq(arbiters.tenantId, tenantId))
      .orderBy(arbiters.name)
      .all()
      .map((row) => ArbiterSchema.parse(row));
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
    const owned = db
      .select({ secretSetId: personaSecretSets.secretSetId })
      .from(sessions)
      .innerJoin(personaSecretSets, eq(personaSecretSets.personaId, sessions.personaId))
      .where(and(eq(sessions.sessionId, caller.sessionId), eq(personaSecretSets.secretSetId, secretSetId)))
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
      this.ctx.storage.transactionSync(() => {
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
      this.ctx.storage.transactionSync(() => {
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
    return this.ctx.storage.transactionSync(() => {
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
        })
        .run();
      if (caller.kind === "Turn") {
        db.insert(rulingTurnCallers).values({ rulingId, sessionId: caller.sessionId, turnId: caller.turnId }).run();
      }
      if (cost.costBasis === "Billed") {
        db.insert(rulingCosts).values({ rulingId, costMicroUsd: cost.costMicroUsd }).run();
      }
      return true;
    });
  }

  protected listRulings(tenantId: string, filter: RulingFilter): RulingMetadata[] | null {
    let keyset: [number, string] | [] = [];
    if (filter.after !== undefined) {
      const [after] = this.ctx.storage.sql
        .exec<{ created_at: number }>("SELECT created_at FROM rulings WHERE ruling_id = ?", filter.after)
        .toArray();
      if (after === undefined) return null;
      keyset = [after.created_at, filter.after];
    }
    return this.ctx.storage.sql
      .exec<RulingRow>(
        `${RULING_SELECT} WHERE a.tenant_id = ?1 AND (?2 IS NULL OR r.arbiter_id = ?2) AND (?3 IS NULL OR tc.session_id = ?3)
        ${keyset.length === 0 ? "" : "AND (r.created_at, r.ruling_id) > (?5, ?6)"}
        ORDER BY r.created_at, r.ruling_id LIMIT ?4`,
        tenantId,
        filter.arbiterId ?? null,
        filter.sessionId ?? null,
        filter.limit ?? RULING_PAGE,
        ...keyset,
      )
      .toArray()
      .map((row) => toRulingMetadata(tenantId, row));
  }

  protected getRuling(tenantId: string, rulingId: string): RulingFound | null {
    const [row] = this.ctx.storage.sql
      .exec<RulingRow>(`${RULING_SELECT} WHERE a.tenant_id = ? AND r.ruling_id = ?`, tenantId, rulingId)
      .toArray();
    if (row === undefined) return null;
    return { ruling: toRulingMetadata(tenantId, row), arbiterModel: row.arbiter_model, documentKey: row.document_key };
  }

  protected recordRulingOutcome({
    tenantId,
    rulingId,
    principalId,
    caller,
    outcome,
    now,
  }: TenantInput<"recordRulingOutcome">): RulingMetadata | null {
    return this.ctx.storage.transactionSync(() => {
      if (this.getRuling(tenantId, rulingId) === null) return null;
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
      return this.getRuling(tenantId, rulingId)?.ruling ?? null;
    });
  }
}
