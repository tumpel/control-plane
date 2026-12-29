import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import {
  and,
  type Column,
  eq,
  gt,
  inArray,
  ne,
  notExists,
  notInArray,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import {
  hostDrains,
  hostReports,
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
import { keepsHostless } from "./tenant-due.ts";
import { everySubscription } from "./tenant-records.ts";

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

type AlarmStorage = Pick<
  DurableObjectStorage,
  "sql" | "kv" | "transactionSync" | "getAlarm" | "setAlarm" | "deleteAlarm"
>;

type DueBounds = { sessionDueTimes: readonly number[]; pushRecoveryAt?: number | undefined; after?: number };

const earliestDueAt = (storage: AlarmStorage, { sessionDueTimes, pushRecoveryAt, after }: DueBounds): number | null => {
  const db = durableDb(storage, tenantSchema);
  const isLater = (dueAt: SQLWrapper): SQL | undefined => (after === undefined ? undefined : gt(dueAt, after));
  const isLaterText = (dueAt: SQLWrapper): SQL | undefined =>
    after === undefined ? undefined : gt(dueAt, new Date(after).toISOString());
  const hostlessHere = keepsHostless(storage) ? sql`0` : undefined;
  const clockHosts = db
    .select({ hostId: hostReports.hostId })
    .from(hostReports)
    .where(eq(hostReports.behindSupervisorApi, 1));
  const clockSessions = db
    .select({ sessionId: sessionRecords.sessionId })
    .from(sessionRecords)
    .where(inArray(sessionRecords.hostId, clockHosts));
  const due = db
    .select({ dueAt: triggerScheduleDues.dueAt })
    .from(triggerScheduleDues)
    .where(and(hostlessHere, isLaterText(triggerScheduleDues.dueAt)))
    .orderBy(triggerScheduleDues.dueAt)
    .limit(1)
    .get();
  const wake = db
    .select({ dueAt: wakeSchedules.dueAt })
    .from(wakeSchedules)
    .where(and(hostlessHere, eq(wakeSchedules.state, "Armed"), isLaterText(wakeSchedules.dueAt)))
    .orderBy(wakeSchedules.dueAt)
    .limit(1)
    .get();
  const deletion = db
    .select({ retryAt: snapshotDeletions.retryAt })
    .from(snapshotDeletions)
    .where(and(hostlessHere, gt(snapshotDeletions.retryAt, after ?? Date.now())))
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
    .where(and(sql`${every.state} != 'Ended'`, notInArray(every.sessionId, clockSessions), isLater(expiryAt)))
    .orderBy(expiryAt)
    .limit(1)
    .get();
  const drain = db
    .select({ revokeAt: hostDrains.revokeAt })
    .from(hostDrains)
    .where(and(notInArray(hostDrains.hostId, clockHosts), isLater(hostDrains.revokeAt)))
    .orderBy(hostDrains.revokeAt)
    .limit(1)
    .get();
  const keyRead = db
    .select({ dueAt: prebuildKeyReads.dueAt })
    .from(prebuildKeyReads)
    .where(and(hostlessHere, noBuildRuns(db), isLater(prebuildKeyReads.dueAt)))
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

export const ringTenantAlarm = async (storage: AlarmStorage, now: number): Promise<void> => {
  if (!keepsHostless(storage)) await storage.setAlarm(now);
};

export const armLaterTenantAlarm = async (
  storage: AlarmStorage,
  sessionDueTimes: readonly number[],
  now: number,
): Promise<void> => {
  const target = earliestDueAt(storage, { sessionDueTimes, after: now });
  if (target !== null) await storage.setAlarm(target);
};
