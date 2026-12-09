import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import { ne } from "drizzle-orm";
import { durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";

const { triggerScheduleDues, turnResends } = tenantSchema;

type AlarmStorage = Pick<DurableObjectStorage, "sql" | "transactionSync" | "getAlarm" | "setAlarm" | "deleteAlarm">;

export const armTenantAlarm = async (
  storage: AlarmStorage,
  cleanupAt: number | null,
  sendingTurnId?: string,
): Promise<void> => {
  const armed = await storage.getAlarm();
  const db = durableDb(storage, tenantSchema);
  const resend = db
    .select({ resendAt: turnResends.resendAt })
    .from(turnResends)
    .where(sendingTurnId === undefined ? undefined : ne(turnResends.turnId, sendingTurnId))
    .orderBy(turnResends.resendAt)
    .limit(1)
    .get();
  const due = db
    .select({ dueAt: triggerScheduleDues.dueAt })
    .from(triggerScheduleDues)
    .orderBy(triggerScheduleDues.dueAt)
    .limit(1)
    .get();
  const at = Math.min(
    resend === undefined ? Number.POSITIVE_INFINITY : Date.parse(resend.resendAt),
    due === undefined ? Number.POSITIVE_INFINITY : Date.parse(due.dueAt),
    cleanupAt ?? Number.POSITIVE_INFINITY,
  );
  const target = Number.isFinite(at) ? at : null;
  if (target === armed) return;
  if (target === null) return storage.deleteAlarm();
  await storage.setAlarm(target);
};
