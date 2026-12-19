import type { D1Database } from "@cloudflare/workers-types/index.ts";
import type { TriggerSchema } from "@tumpel/schemas";
import { and, eq, exists, lte, sql } from "drizzle-orm";
import type { z } from "zod";
import { triggerRouteConditions, triggerRoutes } from "./db/central-schema.ts";
import { type CentralDb, centralDb } from "./db/client.ts";
import { boundValue, singleRow } from "./db/values.ts";
import { type ConditionRow, conditionRows, conditionsOf, matches } from "./trigger-match.ts";

type Trigger = z.infer<typeof TriggerSchema>;

export const matchedTriggers = async (
  db: D1Database,
  tenantId: string,
  source: string,
  event: string,
  payload: unknown,
): Promise<string[]> => {
  const rows = await centralDb(db)
    .select({
      triggerId: triggerRoutes.triggerId,
      position: triggerRouteConditions.position,
      field: triggerRouteConditions.field,
      value: triggerRouteConditions.value,
    })
    .from(triggerRoutes)
    .leftJoin(triggerRouteConditions, eq(triggerRouteConditions.triggerId, triggerRoutes.triggerId))
    .where(and(eq(triggerRoutes.tenantId, tenantId), eq(triggerRoutes.source, source), eq(triggerRoutes.event, event)))
    .orderBy(triggerRoutes.triggerId, triggerRouteConditions.position, triggerRouteConditions.value);
  const byTrigger = new Map<string, ConditionRow[]>();
  for (const { triggerId, position, field, value } of rows) {
    const conditions = byTrigger.get(triggerId) ?? [];
    byTrigger.set(triggerId, conditions);
    if (position !== null && field !== null && value !== null) conditions.push({ position, field, value });
  }
  return [...byTrigger].filter(([, rows]) => matches(conditionsOf(rows), payload)).map(([triggerId]) => triggerId);
};

const holdsVersion = (db: CentralDb, { triggerId, tenantId, updatedAt }: Trigger) =>
  exists(
    db
      .select({ triggerId: triggerRoutes.triggerId })
      .from(triggerRoutes)
      .where(
        and(
          eq(triggerRoutes.triggerId, triggerId),
          eq(triggerRoutes.tenantId, tenantId),
          eq(triggerRoutes.updatedAt, updatedAt),
        ),
      ),
  );

export const projectRoute = async (binding: D1Database, trigger: Trigger): Promise<void> => {
  if (trigger.source.kind === "Schedule") return;
  const { triggerId, tenantId, updatedAt } = trigger;
  const db = centralDb(binding);
  await db.batch([
    db
      .insert(triggerRoutes)
      .values({ triggerId, tenantId, source: trigger.source.kind, event: trigger.source.event, updatedAt })
      .onConflictDoUpdate({
        target: triggerRoutes.triggerId,
        set: { source: sql`excluded.source`, event: sql`excluded.event`, updatedAt: sql`excluded.updated_at` },
        setWhere: sql`excluded.updated_at >= ${triggerRoutes.updatedAt} AND ${triggerRoutes.tenantId} = excluded.tenant_id`,
      }),
    db
      .delete(triggerRouteConditions)
      .where(and(eq(triggerRouteConditions.triggerId, triggerId), holdsVersion(db, trigger))),
    ...conditionRows(trigger.source.conditions).map((row) =>
      db.insert(triggerRouteConditions).select(
        db
          .select({
            triggerId: boundValue("triggerId", triggerId),
            position: boundValue("position", row.position),
            field: boundValue("field", row.field),
            value: boundValue("value", row.value),
          })
          .from(singleRow)
          .where(holdsVersion(db, trigger)),
      ),
    ),
  ]);
};

export const dropRoute = async (
  db: D1Database,
  tenantId: string,
  triggerId: string,
  updatedAt?: number,
): Promise<void> => {
  await centralDb(db)
    .delete(triggerRoutes)
    .where(
      and(
        eq(triggerRoutes.triggerId, triggerId),
        eq(triggerRoutes.tenantId, tenantId),
        updatedAt === undefined ? undefined : lte(triggerRoutes.updatedAt, updatedAt),
      ),
    )
    .run();
};
