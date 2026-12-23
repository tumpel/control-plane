import { ScheduleWhenSchema, TriggerSchema, TurnFailureSchema } from "@tumpel/schemas";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { DurableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { conditionsOf } from "./trigger-match.ts";

type TenantDb = DurableDb<typeof tenantSchema>;

const { refusedWakeNames, wakeSchedules, wakeTriggers } = tenantSchema;

const wakeShape = {
  prompt: z.string(),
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
type Trigger = z.infer<typeof TriggerSchema>;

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

export const storeRefusedWake = (db: TenantDb, sessionId: string, wakeName: string, refusedAt: number): void => {
  db.insert(refusedWakeNames).values({ sessionId, wakeName, refusedAt }).onConflictDoNothing().run();
};

export const dropRefusedWakes = (db: TenantDb, sessionId: string, wakeName?: string): void => {
  const named = wakeName === undefined ? undefined : eq(refusedWakeNames.wakeName, wakeName);
  db.delete(refusedWakeNames)
    .where(and(eq(refusedWakeNames.sessionId, sessionId), named))
    .run();
};

export const takeUntoldWakes = (db: TenantDb, sessionId: string): string[] =>
  db
    .update(refusedWakeNames)
    .set({ told: 1 })
    .where(and(eq(refusedWakeNames.sessionId, sessionId), eq(refusedWakeNames.told, 0)))
    .returning({ wakeName: refusedWakeNames.wakeName })
    .all()
    .map(({ wakeName }) => wakeName);

export const refusedWakesPrompt = (wakeNames: string[]): string =>
  `Tumpel refused the wake-up triggers you asked for under ${wakeNames.join(", ")}, because they went past a limit on wake-up triggers, and your turn ended without them. Those calls changed nothing, so nothing wakes this session for what they asked. Look now at what you were waiting for. If you still have to wait, set the triggers again with a list that fits, or set a Schedule trigger, which no limit counts, and look again then. Tumpel tells you this once for each name.`;

const sharedFields = ({ triggerId, name, createdAt, updatedAt, details }: WakeTrigger | WakeSchedule) => {
  const { personaId, model, prompt, principalId } = details;
  return { triggerId, name, personaId, model, prompt, principalId, createdAt, updatedAt };
};

export const triggerOfWake = (tenantId: string, wake: WakeTrigger): Trigger => {
  const { connectorId, repository, conditions } = wake.details;
  return TriggerSchema.parse({
    ...sharedFields(wake),
    tenantId,
    sessionId: wake.sessionId,
    source: {
      kind: wake.source,
      event: wake.event,
      conditions: conditionsOf(conditions),
      ...(wake.source === "Connector" ? { connectorId, repository } : {}),
    },
  });
};

export const triggerOfSchedule = (tenantId: string, wake: WakeSchedule): Trigger => {
  const { sessionId, details } = wake;
  const { wakes, when, repository, pausedAt, lastRun } = details;
  return TriggerSchema.parse({
    ...sharedFields(wake),
    tenantId,
    ...(wakes === "Session" ? { sessionId } : { handover: { sessionId } }),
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
