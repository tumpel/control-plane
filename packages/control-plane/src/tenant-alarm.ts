import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import { and, type Column, eq, inArray, isNull, lt, ne, notExists, type SQL, sql } from "drizzle-orm";
import { durableDb } from "./db/client.ts";
import {
  hostDrains,
  pushDeliveries,
  pushEventDeliveries,
  rateLimitWakeRetries,
  rateLimitWakes,
  sessionLifecycleClaims,
  sessionLifecycleDues,
  sessionLifecycleStart,
  sessionLifecycleTimers,
  sessions,
  snapshotDeletions,
  subscriptionEnds,
  subscriptions,
  triggerScheduleDues,
  turnResends,
  turns,
} from "./db/tenant-schema.ts";

export const MAX_DELETION_SEND_ATTEMPTS = 10;

export const epochMillis = (column: Column): SQL<number> =>
  sql<number>`cast((julianday(${column}) - 2440587.5) * 86400000 + 0.5 as integer)`;

type AlarmStorage = Pick<DurableObjectStorage, "sql" | "transactionSync" | "getAlarm" | "setAlarm" | "deleteAlarm">;

export const DEFAULT_LIFECYCLE_SECONDS = 300;

type LifecycleState = "Idle" | "Suspended" | "Stopped";

export const lifecycleStartedAt = (storage: Pick<DurableObjectStorage, "sql" | "transactionSync">): number | null =>
  durableDb(storage, {}).select({ startedAt: sessionLifecycleStart.startedAt }).from(sessionLifecycleStart).get()
    ?.startedAt ?? null;

export const legacySession = (
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  state: LifecycleState,
  startedAt: number,
): SQL | undefined => {
  const db = durableDb(storage, {});
  return and(
    eq(sessions.state, state),
    lt(sessions.updatedAt, startedAt),
    notExists(
      db
        .select({ sessionId: sessionLifecycleDues.sessionId })
        .from(sessionLifecycleDues)
        .where(eq(sessionLifecycleDues.sessionId, sessions.sessionId)),
    ),
    notExists(
      db
        .select({ sessionId: sessionLifecycleClaims.sessionId })
        .from(sessionLifecycleClaims)
        .where(eq(sessionLifecycleClaims.sessionId, sessions.sessionId)),
    ),
    notExists(
      db
        .select({ turnId: turns.turnId })
        .from(turns)
        .where(and(eq(turns.sessionId, sessions.sessionId), inArray(turns.state, ["Offered", "Running"]))),
    ),
  );
};

const olderSessionDueAt = (storage: AlarmStorage): number => {
  const startedAt = lifecycleStartedAt(storage);
  if (startedAt === null) return Number.POSITIVE_INFINITY;
  const db = durableDb(storage, {});
  const timers = db.select().from(sessionLifecycleTimers).get();
  const seconds = {
    Idle: timers?.idleSeconds ?? DEFAULT_LIFECYCLE_SECONDS,
    Suspended: timers?.suspendedSeconds ?? DEFAULT_LIFECYCLE_SECONDS,
    Stopped: timers?.stoppedSeconds ?? DEFAULT_LIFECYCLE_SECONDS,
  };
  let at = Number.POSITIVE_INFINITY;
  for (const state of ["Idle", "Suspended", "Stopped"] as const) {
    const oldest = db
      .select({ updatedAt: sessions.updatedAt })
      .from(sessions)
      .where(legacySession(storage, state, startedAt))
      .orderBy(sessions.updatedAt)
      .limit(1)
      .get();
    if (oldest !== undefined) at = Math.min(at, oldest.updatedAt + seconds[state] * 1000);
  }
  return at;
};

export const armTenantAlarm = async (
  storage: AlarmStorage,
  sendingTurnId?: string,
  pushRecoveryAt?: number,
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
    .select({ dueAt: pushEventDeliveries.dueAt })
    .from(pushEventDeliveries)
    .orderBy(pushEventDeliveries.dueAt)
    .limit(1)
    .get();
  const legacyPush = db
    .select({ dueAt: pushDeliveries.dueAt })
    .from(pushDeliveries)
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
    .where(isNull(subscriptionEnds.subscriptionId))
    .orderBy(expiryAt)
    .limit(1)
    .get();
  const lifecycle = db
    .select({ dueAt: sessionLifecycleDues.dueAt })
    .from(sessionLifecycleDues)
    .orderBy(sessionLifecycleDues.dueAt)
    .limit(1)
    .get();
  const drain = db
    .select({ revokeAt: hostDrains.revokeAt })
    .from(hostDrains)
    .orderBy(hostDrains.revokeAt)
    .limit(1)
    .get();
  const at = Math.min(
    drain === undefined ? Number.POSITIVE_INFINITY : drain.revokeAt,
    resend === undefined ? Number.POSITIVE_INFINITY : Date.parse(resend.resendAt),
    due === undefined ? Number.POSITIVE_INFINITY : Date.parse(due.dueAt),
    wake === undefined ? Number.POSITIVE_INFINITY : Date.parse(wake.wakeAt),
    deletion === undefined ? Number.POSITIVE_INFINITY : deletion.retryAt,
    pushDue,
    expiry === undefined ? Number.POSITIVE_INFINITY : expiry.expiryAt,
    lifecycle === undefined ? Number.POSITIVE_INFINITY : Date.parse(lifecycle.dueAt),
    olderSessionDueAt(storage),
  );
  const target = Number.isFinite(at) ? at : null;
  if (target === armed) return;
  if (target === null) return storage.deleteAlarm();
  await storage.setAlarm(target);
};
