import { type ArbiterCreateSchema, ArbiterSchema, type RequestCallerSchema } from "@tumpel/schemas";
import { and, eq } from "drizzle-orm";
import type { z } from "zod";
import { durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { newId } from "./id.ts";
import { TenantCrews } from "./tenant-crews.ts";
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

const { arbiters, personaSecretSets, secretSets, sessions } = tenantSchema;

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
}
