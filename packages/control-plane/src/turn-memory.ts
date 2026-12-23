import { HarnessSchema, type TurnBoxMemorySchema, TurnStateSchema } from "@tumpel/schemas";
import { and, asc, type Column, desc, eq, gt, lt, ne, or, type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import type { DurableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { inJsonList } from "./db/values.ts";
import { namedModel } from "./persona-model.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import type { TurnDetails, TurnRecord } from "./tenant-records.ts";

const { personas, sessionRecords, turnMemory, turnRecords } = tenantSchema;

type TenantDb = DurableDb<typeof tenantSchema>;
type Filter = TenantInput<"groupTurnMemory">["filter"];
type Dimension = TenantInput<"groupTurnMemory">["groupBy"][number];
type Grouped = TenantResult<"groupTurnMemory">["grouped"];
type TurnKey = Pick<TurnRecord, "createdAt" | "turnId">;

const MAX_GROUPS = 10_000;
const ROWS_PER_READ = 5_000;

export const recordTurnMemory = (
  db: TenantDb,
  hostId: string,
  turns: TenantInput<"recordTurnMemory">["turns"],
): void => {
  const reported = db
    .select({
      createdAt: turnRecords.createdAt,
      turnId: turnRecords.turnId,
      sessionId: turnRecords.sessionId,
      personaId: sessionRecords.personaId,
      repository: sessionRecords.repository,
      usedMib: sql<number>`json_extract(reported.value, '$.usedMib')`.as("used_mib"),
    })
    .from(sql`json_each(${JSON.stringify(turns)}) AS reported`)
    .innerJoin(turnRecords, eq(turnRecords.turnId, sql`json_extract(reported.value, '$.turnId')`))
    .innerJoin(sessionRecords, eq(sessionRecords.sessionId, turnRecords.sessionId))
    .where(and(eq(turnRecords.hostId, hostId), ne(turnRecords.boxMemory, "{}")));
  db.insert(turnMemory)
    .select(reported)
    .onConflictDoUpdate({
      target: [turnMemory.createdAt, turnMemory.turnId],
      set: { usedMib: sql`excluded.used_mib` },
      setWhere: ne(turnMemory.usedMib, sql`excluded.used_mib`),
    })
    .run();
};

export const usedMibOf = (
  db: TenantDb,
  { createdAt, turnId }: TurnKey,
): z.infer<typeof TurnBoxMemorySchema>["usedMib"] =>
  db
    .select({ usedMib: turnMemory.usedMib })
    .from(turnMemory)
    .where(and(eq(turnMemory.createdAt, createdAt), eq(turnMemory.turnId, turnId)))
    .get()?.usedMib;

const personaNames = (db: TenantDb): Map<string, string> =>
  new Map(
    db
      .select({ personaId: personas.personaId, name: personas.name })
      .from(personas)
      .all()
      .map(({ personaId, name }) => [personaId, name]),
  );

const startOf = (createdAt: number): TurnKey => ({ createdAt, turnId: "" });

const between = (after: TurnKey, before: TurnKey): SQL => {
  const key = sql`(${turnMemory.createdAt}, ${turnMemory.turnId})`;
  return sql`${key} > (${after.createdAt}, ${after.turnId}) AND ${key} < (${before.createdAt}, ${before.turnId})`;
};

const matches = (filter: Filter, names: ReadonlyMap<string, string>): SQL | undefined =>
  and(
    ...filter.map(({ dimension, values }) => {
      if (dimension === "repository") return inJsonList(turnMemory.repository, values);
      if (dimension === "personaId") return inJsonList(turnMemory.personaId, values);
      const named = [...names].filter(([, name]) => values.includes(name));
      return inJsonList(
        turnMemory.personaId,
        named.map(([personaId]) => personaId),
      );
    }),
  );

function* reportsIn(db: TenantDb, from: number, to: number, matching: SQL | undefined) {
  for (let after = startOf(from); ; ) {
    const page = db
      .select({
        createdAt: turnMemory.createdAt,
        turnId: turnMemory.turnId,
        personaId: turnMemory.personaId,
        repository: turnMemory.repository,
        usedMib: turnMemory.usedMib,
      })
      .from(turnMemory)
      .where(and(between(after, startOf(to)), matching))
      .orderBy(asc(turnMemory.createdAt), asc(turnMemory.turnId))
      .limit(ROWS_PER_READ)
      .all();
    yield* page;
    const last = page.at(-1);
    if (last === undefined || page.length < ROWS_PER_READ) return;
    after = last;
  }
}

const percentile = (ascending: readonly number[], percent: number): number => {
  const value = ascending[Math.max(1, Math.ceil((ascending.length * percent) / 100)) - 1];
  if (value === undefined) throw new Error("a group of turns holds no turn");
  return value;
};

type Group = { bucketStart: number; dimensions: { [Key in Dimension]?: string | undefined }; used: number[] };

export const groupTurnMemory = (
  db: TenantDb,
  { from, to, filter, bucketMs, groupBy }: TenantInput<"groupTurnMemory">,
): Grouped => {
  const names = personaNames(db);
  const groups = new Map<string, Group>();
  for (const { createdAt, personaId, repository, usedMib } of reportsIn(db, from, to, matches(filter, names))) {
    const bucketStart = createdAt - ((createdAt - from) % bucketMs);
    const every = { personaId, personaName: names.get(personaId), repository };
    const key = groupBy.reduce((held, dimension) => `${held}\n${every[dimension] ?? ""}`, `${bucketStart}`);
    const group = groups.get(key);
    if (group !== undefined) {
      group.used.push(usedMib);
      continue;
    }
    if (groups.size === MAX_GROUPS) return { kind: "GroupsOverLimit" };
    const dimensions = Object.fromEntries(groupBy.map((dimension) => [dimension, every[dimension]]));
    groups.set(key, { bucketStart, dimensions, used: [usedMib] });
  }
  return {
    kind: "Grouped",
    groups: [...groups.values()].map(({ bucketStart, dimensions, used }) => {
      const ascending = used.sort((left, right) => left - right);
      return {
        bucketStart,
        ...dimensions,
        count: ascending.length,
        sumMib: ascending.reduce((sum, usedMib) => sum + usedMib, 0),
        minMib: percentile(ascending, 0),
        maxMib: percentile(ascending, 100),
        p50Mib: percentile(ascending, 50),
        p90Mib: percentile(ascending, 90),
        p99Mib: percentile(ascending, 99),
      };
    }),
  };
};

export const listTurnMemory = (
  db: TenantDb,
  { from, to, filter, sessionId, order, limit, after }: TenantInput<"listTurnMemory">,
): TenantResult<"listTurnMemory">["turns"] => {
  const heaviestFirst = order === "ValueDescending";
  const newestFirst = order === "CreatedDescending";
  const orderOf = ({ createdAt, turnId, usedMib }: Record<"createdAt" | "turnId" | "usedMib", Column>): SQL[] => {
    if (heaviestFirst) return [desc(usedMib), asc(turnId)];
    return newestFirst ? [desc(createdAt), desc(turnId)] : [asc(createdAt), asc(turnId)];
  };
  const resumesAfter = after !== undefined && order === "CreatedAscending" && after.createdAt >= from;
  const resumesBefore = after !== undefined && newestFirst && after.createdAt < to;
  const lighter =
    after === undefined || !heaviestFirst
      ? undefined
      : or(
          lt(turnMemory.usedMib, after.usedMib),
          and(eq(turnMemory.usedMib, after.usedMib), gt(turnMemory.turnId, after.turnId)),
        );
  const page = db
    .select()
    .from(turnMemory)
    .where(
      and(
        between(resumesAfter ? after : startOf(from), resumesBefore ? after : startOf(to)),
        lighter,
        sessionId === undefined ? undefined : eq(turnMemory.sessionId, sessionId),
        matches(filter, personaNames(db)),
      ),
    )
    .orderBy(...orderOf(turnMemory))
    .limit(limit)
    .as("page");
  return db
    .select({
      turnId: page.turnId,
      createdAt: page.createdAt,
      usedMib: page.usedMib,
      sessionId: page.sessionId,
      personaId: page.personaId,
      personaName: personas.name,
      repository: page.repository,
      harness: sessionRecords.harness,
      model: sql<TurnDetails["model"]>`json_extract(${turnRecords.details}, '$.model')`,
      modelSource: sql<TurnDetails["modelSource"]>`json_extract(${turnRecords.details}, '$.modelSource')`,
      outcome: turnRecords.state,
    })
    .from(page)
    .innerJoin(turnRecords, eq(turnRecords.turnId, page.turnId))
    .innerJoin(sessionRecords, eq(sessionRecords.sessionId, page.sessionId))
    .leftJoin(personas, eq(personas.personaId, page.personaId))
    .orderBy(...orderOf(page))
    .all()
    .map(({ personaName, model, modelSource, harness, outcome, ...turn }) => ({
      ...turn,
      personaName: personaName ?? undefined,
      harness: HarnessSchema.parse(harness),
      model: namedModel({ model, model_source: modelSource }) ?? undefined,
      outcome: TurnStateSchema.parse(outcome),
    }));
};
