import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import {
  and,
  type Column,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  ne,
  notExists,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { durableDb } from "./db/client.ts";
import {
  configurationPrebuilds,
  hostDrains,
  prebuildKeyReads,
  pushDeliveries,
  pushEventDeliveries,
  rateLimitWakeRetries,
  rateLimitWakes,
  sessionLifecycleDues,
  snapshotDeletions,
  subscriptionEnds,
  subscriptions,
  triggerScheduleDues,
  turnResends,
} from "./db/tenant-schema.ts";
import { RUNNING_BUILD_STATES } from "./prebuild-rules.ts";

export const MAX_DELETION_SEND_ATTEMPTS = 10;
export const PLATFORM_ALARM_RETRY_LIMIT = 6;

export const epochMillis = (column: Column): SQL<number> =>
  sql<number>`cast((julianday(${column}) - 2440587.5) * 86400000 + 0.5 as integer)`;

type AlarmStorage = Pick<DurableObjectStorage, "sql" | "transactionSync" | "getAlarm" | "setAlarm" | "deleteAlarm">;

type DueBounds = { sendingTurnId?: string | undefined; pushRecoveryAt?: number | undefined; after?: number };

const earliestDueAt = (storage: AlarmStorage, { sendingTurnId, pushRecoveryAt, after }: DueBounds): number | null => {
  const db = durableDb(storage, {});
  const isLater = (dueAt: SQLWrapper): SQL | undefined => (after === undefined ? undefined : gt(dueAt, after));
  const isLaterText = (dueAt: SQLWrapper): SQL | undefined =>
    after === undefined ? undefined : gt(dueAt, new Date(after).toISOString());
  const resend = db
    .select({ resendAt: turnResends.resendAt })
    .from(turnResends)
    .where(
      and(
        sendingTurnId === undefined ? undefined : ne(turnResends.turnId, sendingTurnId),
        isLaterText(turnResends.resendAt),
      ),
    )
    .orderBy(turnResends.resendAt)
    .limit(1)
    .get();
  const due = db
    .select({ dueAt: triggerScheduleDues.dueAt })
    .from(triggerScheduleDues)
    .where(isLaterText(triggerScheduleDues.dueAt))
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
    .where(isLaterText(wakeAt))
    .orderBy(wakeAt)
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
  const expiryAt = epochMillis(subscriptions.expiresAt);
  const expiry = db
    .select({ expiryAt })
    .from(subscriptions)
    .leftJoin(subscriptionEnds, eq(subscriptionEnds.subscriptionId, subscriptions.subscriptionId))
    .where(and(isNull(subscriptionEnds.subscriptionId), isLater(expiryAt)))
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
  const lifecycle = db
    .select({ dueAt: sessionLifecycleDues.dueAt })
    .from(sessionLifecycleDues)
    .where(isLater(sessionLifecycleDues.dueAt))
    .orderBy(sessionLifecycleDues.dueAt)
    .limit(1)
    .get();
  const keyRead = db
    .select({ dueAt: prebuildKeyReads.dueAt })
    .from(prebuildKeyReads)
    .where(
      and(
        notExists(
          db
            .select({ prebuildId: configurationPrebuilds.prebuildId })
            .from(configurationPrebuilds)
            .where(
              and(
                eq(configurationPrebuilds.prebuildConfigurationId, prebuildKeyReads.prebuildConfigurationId),
                inArray(configurationPrebuilds.state, RUNNING_BUILD_STATES),
              ),
            ),
        ),
        isLater(prebuildKeyReads.dueAt),
      ),
    )
    .orderBy(prebuildKeyReads.dueAt)
    .limit(1)
    .get();
  const at = Math.min(
    keyRead === undefined ? Number.POSITIVE_INFINITY : keyRead.dueAt,
    lifecycle === undefined ? Number.POSITIVE_INFINITY : lifecycle.dueAt,
    drain === undefined ? Number.POSITIVE_INFINITY : drain.revokeAt,
    resend === undefined ? Number.POSITIVE_INFINITY : Date.parse(resend.resendAt),
    due === undefined ? Number.POSITIVE_INFINITY : Date.parse(due.dueAt),
    wake === undefined ? Number.POSITIVE_INFINITY : Date.parse(wake.wakeAt),
    deletion === undefined ? Number.POSITIVE_INFINITY : deletion.retryAt,
    pushDue,
    expiry === undefined ? Number.POSITIVE_INFINITY : expiry.expiryAt,
  );
  return Number.isFinite(at) ? at : null;
};

export const armTenantAlarm = async (
  storage: AlarmStorage,
  sendingTurnId?: string,
  pushRecoveryAt?: number,
): Promise<void> => {
  const armed = await storage.getAlarm();
  const target = earliestDueAt(storage, { sendingTurnId, pushRecoveryAt });
  if (target === armed) return;
  if (target === null) return storage.deleteAlarm();
  await storage.setAlarm(target);
};

export const armLaterTenantAlarm = async (storage: AlarmStorage, now: number): Promise<void> => {
  const target = earliestDueAt(storage, { after: now });
  if (target !== null) await storage.setAlarm(target);
};
