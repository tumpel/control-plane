import { ScheduleWhenSchema, TriggerSchema, TurnFailureSchema } from "@tumpel/schemas";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { DurableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { promptKey, shownText } from "./prompts.ts";
import { conditionsOf } from "./trigger-match.ts";

type TenantDb = DurableDb<typeof tenantSchema>;

const { wakeSchedules, wakeTriggers } = tenantSchema;

const wakeShape = {
  prompt: z.string(),
  promptId: z.string().optional(),
  principalId: z.string(),
  personaId: z.string(),
  model: z.string().optional(),
  repository: z.string().optional(),
  armedBySessionId: z.string().optional(),
};

export const WakeTriggerDetailsSchema = z.strictObject({
  ...wakeShape,
  connectorId: z.string().optional(),
  conditions: z.array(z.strictObject({ position: z.number(), field: z.string(), value: z.string() })),
});

export const WakeScheduleDetailsSchema = z.strictObject({
  ...wakeShape,
  wakes: z.enum(["Session", "Handover"]),
  when: ScheduleWhenSchema,
  pausedAt: z.number().optional(),
  lastRun: z.strictObject({ dueAt: z.string(), firedAt: z.number() }).optional(),
  failure: z
    .strictObject({ reason: TurnFailureSchema.shape.reason, failureCount: z.number(), updatedAt: z.number() })
    .optional(),
});

export type WakeTrigger = Omit<typeof wakeTriggers.$inferSelect, "details"> & {
  details: z.infer<typeof WakeTriggerDetailsSchema>;
};
export type WakeSchedule = Omit<typeof wakeSchedules.$inferSelect, "details"> & {
  details: z.infer<typeof WakeScheduleDetailsSchema>;
};
export const StoredTriggerSchema = TriggerSchema.extend({ promptFile: z.string().optional() });
export type StoredTrigger = z.infer<typeof StoredTriggerSchema>;

export const wakeTrigger = (db: TenantDb, triggerId: string): WakeTrigger | null => {
  const row = db.select().from(wakeTriggers).where(eq(wakeTriggers.triggerId, triggerId)).get();
  return row === undefined ? null : { ...row, details: WakeTriggerDetailsSchema.parse(JSON.parse(row.details)) };
};

export const wakeSchedule = (db: TenantDb, triggerId: string): WakeSchedule | null => {
  const row = db.select().from(wakeSchedules).where(eq(wakeSchedules.triggerId, triggerId)).get();
  return row === undefined ? null : { ...row, details: WakeScheduleDetailsSchema.parse(JSON.parse(row.details)) };
};

export const insertWakeTrigger = (db: TenantDb, wake: WakeTrigger): void => {
  db.insert(wakeTriggers)
    .values({ ...wake, details: JSON.stringify(wake.details) })
    .run();
};

export const insertWakeSchedule = (db: TenantDb, wake: WakeSchedule): void => {
  db.insert(wakeSchedules)
    .values({ ...wake, details: JSON.stringify(wake.details) })
    .run();
};

export const updateWakeSchedule = (
  db: TenantDb,
  { triggerId, details }: WakeSchedule,
  {
    details: changed,
    ...columns
  }: Partial<Pick<WakeSchedule, "state" | "dueAt" | "updatedAt">> & {
    details: { [Field in keyof WakeSchedule["details"]]?: WakeSchedule["details"][Field] | undefined };
  },
): void => {
  db.update(wakeSchedules)
    .set({ ...columns, details: JSON.stringify({ ...details, ...changed }) })
    .where(eq(wakeSchedules.triggerId, triggerId))
    .run();
};

export const wakesSession = sql`json_extract(${wakeSchedules.details}, '$.wakes') = 'Session'`;

export const wakingSessions = (db: TenantDb): Set<string> => {
  const triggered = db.select({ sessionId: wakeTriggers.sessionId }).from(wakeTriggers).all();
  const scheduled = db
    .select({ sessionId: wakeSchedules.sessionId })
    .from(wakeSchedules)
    .where(and(eq(wakeSchedules.state, "Armed"), wakesSession))
    .all();
  return new Set([...triggered, ...scheduled].map(({ sessionId }) => sessionId));
};

const sharedFields = (tenantId: string, wake: WakeTrigger | WakeSchedule) => {
  const { triggerId, name, createdAt, updatedAt, details } = wake;
  const { personaId, model, prompt, promptId = "", principalId } = details;
  const text = shownText(prompt, promptKey(tenantId, triggerId, promptId));
  return { triggerId, tenantId, name, personaId, model, ...text, principalId, createdAt, updatedAt };
};

export const triggerOfWake = (tenantId: string, wake: WakeTrigger): StoredTrigger => {
  const { connectorId, repository, conditions } = wake.details;
  return StoredTriggerSchema.parse({
    ...sharedFields(tenantId, wake),
    sessionId: wake.sessionId,
    source: {
      kind: wake.source,
      event: wake.event,
      conditions: conditionsOf(conditions),
      ...(wake.source === "Connector" ? { connectorId, repository } : {}),
    },
  });
};

export const triggerOfSchedule = (tenantId: string, wake: WakeSchedule): StoredTrigger => {
  const { sessionId, details } = wake;
  const { wakes, when, repository, pausedAt, lastRun } = details;
  return StoredTriggerSchema.parse({
    ...sharedFields(tenantId, wake),
    ...(wakes === "Session" ? { sessionId } : { handover: { sessionId } }),
    sessionTitle: wake.sessionTitle || undefined,
    source: {
      kind: "Schedule",
      when,
      repository,
      state:
        pausedAt === undefined
          ? { kind: "Armed", nextRunAt: wake.dueAt }
          : { kind: "Paused", pausedAt: new Date(pausedAt).toISOString() },
      lastRun:
        lastRun === undefined
          ? { kind: "Never" }
          : { kind: "Ran", dueAt: lastRun.dueAt, firedAt: new Date(lastRun.firedAt).toISOString() },
    },
  });
};
