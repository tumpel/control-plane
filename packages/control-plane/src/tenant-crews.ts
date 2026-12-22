import { CrewSchema } from "@tumpel/schemas";
import { and, asc, eq, or } from "drizzle-orm";
import type { z } from "zod";
import type { ConfigCrew } from "./configs.ts";
import { durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { inJsonList } from "./db/values.ts";
import { newId } from "./id.ts";
import { keyset, NAMED_ORDER, orderedBy, PAGE_LIMIT, pageOf, searched } from "./paging.ts";
import { UNNAMED_MODEL } from "./persona-model.ts";
import { TenantRecallWebhooks } from "./recall-webhooks.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import { uniquely } from "./unique-write.ts";

type Crew = z.infer<typeof CrewSchema>;
type CrewWrite = TenantInput<"createCrew">["crew"];
type CrewWritten = TenantResult<"createCrew">["written"];
type CrewRow = typeof tenantSchema.crews.$inferSelect;
type CrewMemberRow = typeof tenantSchema.crewMembers.$inferSelect;

const { arbiters, crewArbiters, crews, crewMembers, personas } = tenantSchema;

const toCrew = (row: CrewRow, members: CrewMemberRow[], arbiterId: string | null): Crew =>
  CrewSchema.parse({
    crewId: row.crewId,
    tenantId: row.tenantId,
    name: row.name,
    foremanPersonaId: row.foremanPersonaId,
    members: members.map(({ personaId, model, modelNamed, description }) => ({
      personaId,
      model: modelNamed === 1 ? model : undefined,
      description,
    })),
    picker: arbiterId === null ? { kind: "Foreman" } : { kind: "Arbiter", arbiterId },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

export abstract class TenantCrews extends TenantRecallWebhooks {
  protected allCrews(tenantId: string): Crew[] {
    return this.crewsOf(
      durableDb(this.ctx.storage, tenantSchema)
        .select({ crew: crews, arbiterId: crewArbiters.arbiterId })
        .from(crews)
        .leftJoin(crewArbiters, eq(crewArbiters.crewId, crews.crewId))
        .where(eq(crews.tenantId, tenantId))
        .orderBy(asc(crews.createdAt), asc(crews.crewId))
        .all(),
    );
  }

  protected listCrews({
    tenantId,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
    foremanPersonaId,
  }: TenantInput<"listCrews">): TenantResult<"listCrews"> {
    const field = orderedBy(order, NAMED_ORDER);
    const page = keyset(order, crews[field], crews.crewId, after);
    const rows = durableDb(this.ctx.storage, tenantSchema)
      .select({ crew: crews, arbiterId: crewArbiters.arbiterId })
      .from(crews)
      .leftJoin(crewArbiters, eq(crewArbiters.crewId, crews.crewId))
      .where(
        and(
          eq(crews.tenantId, tenantId),
          searched(search, crews.name),
          foremanPersonaId === undefined ? undefined : eq(crews.foremanPersonaId, foremanPersonaId),
          page.where,
        ),
      )
      .orderBy(...page.orderBy)
      .limit(limit + 1)
      .all();
    const kept = this.crewsOf(rows.slice(0, limit));
    const { nextCursor } = pageOf(
      rows,
      limit,
      order,
      ({ crew }) => ({ id: crew.crewId, key: crew[field] }),
      () => null,
    );
    return { crews: kept, nextCursor };
  }

  private crewsOf(rows: { crew: CrewRow; arbiterId: string | null }[]): Crew[] {
    const members = durableDb(this.ctx.storage, tenantSchema)
      .select()
      .from(crewMembers)
      .where(
        inJsonList(
          crewMembers.crewId,
          rows.map(({ crew }) => crew.crewId),
        ),
      )
      .orderBy(asc(crewMembers.position))
      .all();
    return rows.map(({ crew, arbiterId }) =>
      toCrew(
        crew,
        members.filter(({ crewId }) => crewId === crew.crewId),
        arbiterId,
      ),
    );
  }

  protected getCrew(tenantId: string, crewId: string): Crew | null {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const row = db
      .select({ crew: crews, arbiterId: crewArbiters.arbiterId })
      .from(crews)
      .leftJoin(crewArbiters, eq(crewArbiters.crewId, crews.crewId))
      .where(and(eq(crews.tenantId, tenantId), eq(crews.crewId, crewId)))
      .get();
    if (row === undefined) return null;
    const members = db
      .select()
      .from(crewMembers)
      .where(eq(crewMembers.crewId, crewId))
      .orderBy(asc(crewMembers.position))
      .all();
    return toCrew(row.crew, members, row.arbiterId);
  }

  protected writeCrew(tenantId: string, crewId: string | null, crew: CrewWrite, now: number): CrewWritten {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const written = uniquely(() =>
      this.ctx.storage.transactionSync((): CrewWritten => {
        const named = new Set([crew.foremanPersonaId, ...crew.members.map(({ personaId }) => personaId)]);
        const missing = [...named].find(
          (personaId) =>
            db
              .select({ personaId: personas.personaId })
              .from(personas)
              .where(and(eq(personas.tenantId, tenantId), eq(personas.personaId, personaId)))
              .get() === undefined,
        );
        if (missing !== undefined) return { kind: "PersonaNotFound", personaId: missing };
        const { picker } = crew;
        if (
          picker.kind === "Arbiter" &&
          db
            .select({ arbiterId: arbiters.arbiterId })
            .from(arbiters)
            .where(and(eq(arbiters.tenantId, tenantId), eq(arbiters.arbiterId, picker.arbiterId)))
            .get() === undefined
        ) {
          return { kind: "ArbiterNotFound", arbiterId: picker.arbiterId };
        }
        const id = this.storeCrew(tenantId, crewId, crew, now);
        if (id === null) return { kind: "NotFound" };
        const read = this.getCrew(tenantId, id);
        if (read === null) throw new Error(`crew ${id} was written and then not found`);
        return { kind: "Written", crew: read };
      }),
    );
    return written.ok ? written.value : { kind: "Conflict", constraint: written.constraint };
  }

  private storeCrew(tenantId: string, crewId: string | null, crew: CrewWrite, now: number): string | null {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const { picker } = crew;
    const id = crewId ?? newId();
    const fields = { name: crew.name, foremanPersonaId: crew.foremanPersonaId, updatedAt: now };
    if (crewId === null) {
      db.insert(crews)
        .values({ crewId: id, tenantId, createdAt: now, ...fields })
        .run();
    } else {
      const updated = db
        .update(crews)
        .set(fields)
        .where(and(eq(crews.tenantId, tenantId), eq(crews.crewId, id)))
        .returning({ crewId: crews.crewId })
        .get();
      if (updated === undefined) return null;
      db.delete(crewMembers).where(eq(crewMembers.crewId, id)).run();
      db.delete(crewArbiters).where(eq(crewArbiters.crewId, id)).run();
    }
    if (picker.kind === "Arbiter") db.insert(crewArbiters).values({ crewId: id, arbiterId: picker.arbiterId }).run();
    crew.members.forEach(({ personaId, model, description }, position) => {
      db.insert(crewMembers)
        .values({
          crewId: id,
          personaId,
          model: model ?? UNNAMED_MODEL,
          modelNamed: Number(model !== undefined),
          description,
          position,
        })
        .run();
    });
    return id;
  }

  protected writeConfigCrew(tenantId: string, crewId: string | null, crew: ConfigCrew, now: number): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const personaId = (name: string): string => {
      const row = db
        .select({ personaId: personas.personaId })
        .from(personas)
        .where(and(eq(personas.tenantId, tenantId), eq(personas.name, name)))
        .get();
      if (row === undefined) throw new Error(`crew ${crew.name} names persona ${name}, which the apply did not hold`);
      return row.personaId;
    };
    const missing = (name: string): never => {
      throw new Error(`crew ${crew.name} names arbiter ${name}, which the apply did not hold`);
    };
    const { picker } = crew;
    const stored = this.storeCrew(
      tenantId,
      crewId,
      {
        name: crew.name,
        foremanPersonaId: personaId(crew.foremanPersonaName),
        members: crew.members.map(({ personaName, model, description }) => ({
          personaId: personaId(personaName),
          ...(model === undefined ? {} : { model }),
          description,
        })),
        picker:
          picker.kind === "Arbiter"
            ? {
                kind: "Arbiter",
                arbiterId: this.arbiterNamed(tenantId, picker.arbiterName) ?? missing(picker.arbiterName),
              }
            : { kind: "Foreman" },
      },
      now,
    );
    if (stored === null) throw new Error(`crew ${crew.name} vanished during the apply`);
  }

  protected arbiterNamed(tenantId: string, name: string): string | null {
    return (
      durableDb(this.ctx.storage, tenantSchema)
        .select({ arbiterId: arbiters.arbiterId })
        .from(arbiters)
        .where(and(eq(arbiters.tenantId, tenantId), eq(arbiters.name, name)))
        .get()?.arbiterId ?? null
    );
  }

  protected deleteCrew(tenantId: string, crewId: string): boolean {
    return (
      durableDb(this.ctx.storage, tenantSchema)
        .delete(crews)
        .where(and(eq(crews.tenantId, tenantId), eq(crews.crewId, crewId)))
        .returning({ crewId: crews.crewId })
        .get() !== undefined
    );
  }

  protected crewsHolding(personaId: string): string[] {
    return durableDb(this.ctx.storage, tenantSchema)
      .selectDistinct({ name: crews.name })
      .from(crews)
      .leftJoin(crewMembers, eq(crewMembers.crewId, crews.crewId))
      .where(or(eq(crews.foremanPersonaId, personaId), eq(crewMembers.personaId, personaId)))
      .orderBy(asc(crews.name))
      .all()
      .map(({ name }) => name);
  }

  protected crewsNaming(arbiterId: string, changed: ReadonlySet<string> = new Set()): string[] {
    return durableDb(this.ctx.storage, tenantSchema)
      .select({ crewId: crews.crewId, name: crews.name })
      .from(crewArbiters)
      .innerJoin(crews, eq(crews.crewId, crewArbiters.crewId))
      .where(eq(crewArbiters.arbiterId, arbiterId))
      .orderBy(asc(crews.name))
      .all()
      .filter(({ crewId }) => !changed.has(crewId))
      .map(({ name }) => name);
  }
}
