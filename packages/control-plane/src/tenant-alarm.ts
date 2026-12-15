import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import { and, eq, lt, ne, sql } from "drizzle-orm";
import { durableDb } from "./db/client.ts";
import {
  pushDeliveries,
  rateLimitWakeRetries,
  rateLimitWakes,
  snapshotDeletions,
  triggerScheduleDues,
  turnResends,
} from "./db/tenant-schema.ts";

export const MAX_DELETION_SEND_ATTEMPTS = 10;

type AlarmStorage = Pick<DurableObjectStorage, "sql" | "transactionSync" | "getAlarm" | "setAlarm" | "deleteAlarm">;

export const armTenantAlarm = async (
  storage: AlarmStorage,
  cleanupAt: number | null,
  sendingTurnId?: string,
): Promise<void> => {
  const armed = await storage.getAlarm();
  const db = durableDb(storage, {});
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
  const wakeAt = sql<string>`coalesce(${rateLimitWakeRetries.dueAt}, ${rateLimitWakes.wakeAt})`;
  const wake = db
    .select({ wakeAt })
    .from(rateLimitWakes)
    .leftJoin(
      rateLimitWakeRetries,
      and(
        eq(rateLimitWakeRetries.sessionId, rateLimitWakes.sessionId),
        eq(rateLimitWakeRetries.wakeAt, rateLimitWakes.wakeAt),
      ),
    )
    .orderBy(wakeAt)
    .limit(1)
    .get();
  const deletion = db
    .select({ retryAt: snapshotDeletions.retryAt })
    .from(snapshotDeletions)
    .where(lt(snapshotDeletions.attempts, MAX_DELETION_SEND_ATTEMPTS))
    .orderBy(snapshotDeletions.retryAt)
    .limit(1)
    .get();
  const push = db
    .select({ dueAt: pushDeliveries.dueAt })
    .from(pushDeliveries)
    .orderBy(pushDeliveries.dueAt)
    .limit(1)
    .get();
  const at = Math.min(
    resend === undefined ? Number.POSITIVE_INFINITY : Date.parse(resend.resendAt),
    due === undefined ? Number.POSITIVE_INFINITY : Date.parse(due.dueAt),
    wake === undefined ? Number.POSITIVE_INFINITY : Date.parse(wake.wakeAt),
    deletion === undefined ? Number.POSITIVE_INFINITY : deletion.retryAt,
    push === undefined ? Number.POSITIVE_INFINITY : push.dueAt,
    cleanupAt ?? Number.POSITIVE_INFINITY,
  );
  const target = Number.isFinite(at) ? at : null;
  if (target === armed) return;
  if (target === null) return storage.deleteAlarm();
  await storage.setAlarm(target);
};
