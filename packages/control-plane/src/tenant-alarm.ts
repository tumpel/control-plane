import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import { and, type Column, eq, gt, inArray, lt, ne, notExists, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import {
  hostDrains,
  judgementsDue,
  prebuildKeyReads,
  prebuildRecords,
  pushDeliveries,
  pushEventDeliveries,
  sessionRecords,
  snapshotDeletions,
  triggerScheduleDues,
  wakeSchedules,
} from "./db/tenant-schema.ts";
import { RUNNING_BUILD_STATES } from "./prebuild-rules.ts";
import { everySubscription } from "./tenant-records.ts";

export const MAX_DELETION_SEND_ATTEMPTS = 10;
export const PLATFORM_ALARM_RETRY_LIMIT = 6;

export const epochMillis = (column: Column): SQL<number> =>
  sql<number>`cast((julianday(${column}) - 2440587.5) * 86400000 + 0.5 as integer)`;

export const noBuildRuns = (db: DurableDb<typeof tenantSchema>): SQL =>
  notExists(
    db
      .select({ prebuildId: prebuildRecords.prebuildId })
      .from(prebuildRecords)
      .innerJoin(sessionRecords, eq(sessionRecords.sessionId, prebuildRecords.sessionId))
      .where(
        and(
          eq(prebuildRecords.prebuildConfigurationId, prebuildKeyReads.prebuildConfigurationId),
          inArray(prebuildRecords.state, RUNNING_BUILD_STATES),
          ne(sessionRecords.state, "Stopped"),
        ),
      ),
  );

type AlarmStorage = Pick<DurableObjectStorage, "sql" | "transactionSync" | "getAlarm" | "setAlarm" | "deleteAlarm">;

type DueBounds = { sessionDueTimes: readonly number[]; pushRecoveryAt?: number | undefined; after?: number };

const earliestDueAt = (storage: AlarmStorage, { sessionDueTimes, pushRecoveryAt, after }: DueBounds): number | null => {
  const db = durableDb(storage, tenantSchema);
  const isLater = (dueAt: SQLWrapper): SQL | undefined => (after === undefined ? undefined : gt(dueAt, after));
  const isLaterText = (dueAt: SQLWrapper): SQL | undefined =>
    after === undefined ? undefined : gt(dueAt, new Date(after).toISOString());
  const due = db
    .select({ dueAt: triggerScheduleDues.dueAt })
    .from(triggerScheduleDues)
    .where(isLaterText(triggerScheduleDues.dueAt))
    .orderBy(triggerScheduleDues.dueAt)
    .limit(1)
    .get();
  const wake = db
    .select({ dueAt: wakeSchedules.dueAt })
    .from(wakeSchedules)
    .where(and(eq(wakeSchedules.state, "Armed"), isLaterText(wakeSchedules.dueAt)))
    .orderBy(wakeSchedules.dueAt)
    .limit(1)
    .get();
  const deletion = db
    .select({ retryAt: snapshotDeletions.retryAt })
    .from(snapshotDeletions)
    .where(and(lt(snapshotDeletions.attempts, MAX_DELETION_SEND_ATTEMPTS), isLater(snapshotDeletions.retryAt)))
    .orderBy(snapshotDeletions.retryAt)
    .limit(1)
    .get();
  const push = db
    .select({ dueAt: pushEventDeliveries.dueAt })
    .from(pushEventDeliveries)
    .where(isLater(pushEventDeliveries.dueAt))
    .orderBy(pushEventDeliveries.dueAt)
    .limit(1)
    .get();
  const legacyPush = db
    .select({ dueAt: pushDeliveries.dueAt })
    .from(pushDeliveries)
    .where(isLater(pushDeliveries.dueAt))
    .orderBy(pushDeliveries.dueAt)
    .limit(1)
    .get();
  const pushDue =
    pushRecoveryAt ?? Math.min(push?.dueAt ?? Number.POSITIVE_INFINITY, legacyPush?.dueAt ?? Number.POSITIVE_INFINITY);
  const every = everySubscription(db);
  const expiryAt = epochMillis(every.expiresAt);
  const expiry = db
    .select({ expiryAt })
    .from(every)
    .where(and(sql`${every.state} != 'Ended'`, isLater(expiryAt)))
    .orderBy(expiryAt)
    .limit(1)
    .get();
  const drain = db
    .select({ revokeAt: hostDrains.revokeAt })
    .from(hostDrains)
    .where(isLater(hostDrains.revokeAt))
    .orderBy(hostDrains.revokeAt)
    .limit(1)
    .get();
  const keyRead = db
    .select({ dueAt: prebuildKeyReads.dueAt })
    .from(prebuildKeyReads)
    .where(and(noBuildRuns(db), isLater(prebuildKeyReads.dueAt)))
    .orderBy(prebuildKeyReads.dueAt)
    .limit(1)
    .get();
  const judgement = db
    .select({ dueAt: judgementsDue.dueAt })
    .from(judgementsDue)
    .where(isLater(judgementsDue.dueAt))
    .orderBy(judgementsDue.dueAt)
    .limit(1)
    .get();
  const at = Math.min(
    judgement === undefined ? Number.POSITIVE_INFINITY : judgement.dueAt,
    keyRead === undefined ? Number.POSITIVE_INFINITY : keyRead.dueAt,
    ...sessionDueTimes.filter((dueAt) => after === undefined || dueAt > after),
    drain === undefined ? Number.POSITIVE_INFINITY : drain.revokeAt,
    due === undefined ? Number.POSITIVE_INFINITY : Date.parse(due.dueAt),
    wake === undefined ? Number.POSITIVE_INFINITY : Date.parse(wake.dueAt),
    deletion === undefined ? Number.POSITIVE_INFINITY : deletion.retryAt,
    pushDue,
    expiry === undefined ? Number.POSITIVE_INFINITY : expiry.expiryAt,
  );
  return Number.isFinite(at) ? at : null;
};

export const armTenantAlarm = async (
  storage: AlarmStorage,
  sessionDueTimes: readonly number[],
  pushRecoveryAt?: number,
): Promise<void> => {
  const armed = await storage.getAlarm();
  const target = earliestDueAt(storage, { sessionDueTimes, pushRecoveryAt });
  if (target === null || (armed !== null && armed <= target)) return;
  await storage.setAlarm(target);
};

export const ringTenantAlarm = (storage: AlarmStorage, now: number): Promise<void> => storage.setAlarm(now);

export const armLaterTenantAlarm = async (
  storage: AlarmStorage,
  sessionDueTimes: readonly number[],
  now: number,
): Promise<void> => {
  const target = earliestDueAt(storage, { sessionDueTimes, after: now });
  if (target !== null) await storage.setAlarm(target);
};
