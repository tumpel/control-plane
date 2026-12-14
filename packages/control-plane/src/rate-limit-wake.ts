import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import { and, eq, lte, notExists, notInArray, sql } from "drizzle-orm";
import { durableDb } from "./db/client.ts";
import { rateLimitWakeRetries, rateLimitWakes, sessions, turnFailures, turns } from "./db/tenant-schema.ts";

export type RateLimitWaker = { sessionId: string; turnId: string; action: string };

export type DueWake = {
  sessionId: string;
  wakeAt: string;
  action: string;
  refusedAt: string;
  principalId: string;
  attempts: number;
};

export const storeWake = (
  storage: DurableObjectStorage,
  { sessionId, turnId, action }: RateLimitWaker,
  refusedAt: string,
  wakeAt: string,
): void => {
  const db = durableDb(storage, {});
  const cancelled = db
    .select({ turnId: turnFailures.turnId })
    .from(turnFailures)
    .innerJoin(turns, eq(turns.turnId, turnFailures.turnId))
    .where(and(eq(turns.turnId, turnId), eq(turns.state, "Failed"), eq(turnFailures.reason, "Cancelled")));
  db.insert(rateLimitWakes)
    .select(
      db
        .select({
          sessionId: sessions.sessionId,
          wakeAt: sql<string>`${wakeAt}`.as("wake_at"),
          action: sql<string>`${action}`.as("action"),
          refusedAt: sql<string>`${refusedAt}`.as("refused_at"),
          attempts: sql<number>`0`.as("attempts"),
        })
        .from(sessions)
        .where(
          and(
            eq(sessions.sessionId, sessionId),
            notInArray(sessions.state, ["Stopping", "Archived"]),
            notExists(cancelled),
          ),
        ),
    )
    .onConflictDoNothing()
    .run();
};

export const dueWakes = (storage: DurableObjectStorage, now: string): DueWake[] => {
  const dueAt = sql<string>`coalesce(${rateLimitWakeRetries.dueAt}, ${rateLimitWakes.wakeAt})`;
  return durableDb(storage, {})
    .select({
      sessionId: rateLimitWakes.sessionId,
      wakeAt: rateLimitWakes.wakeAt,
      action: rateLimitWakes.action,
      refusedAt: rateLimitWakes.refusedAt,
      principalId: sessions.principalId,
      attempts: rateLimitWakes.attempts,
    })
    .from(rateLimitWakes)
    .innerJoin(sessions, eq(sessions.sessionId, rateLimitWakes.sessionId))
    .leftJoin(
      rateLimitWakeRetries,
      and(
        eq(rateLimitWakeRetries.sessionId, rateLimitWakes.sessionId),
        eq(rateLimitWakeRetries.wakeAt, rateLimitWakes.wakeAt),
      ),
    )
    .where(lte(dueAt, now))
    .orderBy(dueAt, rateLimitWakes.wakeAt)
    .all();
};

export const retryWake = (storage: DurableObjectStorage, wake: DueWake, dueAt: string): void => {
  const db = durableDb(storage, {});
  storage.transactionSync(() => {
    const retried = db
      .update(rateLimitWakes)
      .set({ attempts: wake.attempts + 1 })
      .where(
        and(
          eq(rateLimitWakes.sessionId, wake.sessionId),
          eq(rateLimitWakes.wakeAt, wake.wakeAt),
          eq(rateLimitWakes.attempts, wake.attempts),
        ),
      )
      .returning({ sessionId: rateLimitWakes.sessionId })
      .get();
    if (retried === undefined) return;
    db.insert(rateLimitWakeRetries)
      .values({ sessionId: wake.sessionId, wakeAt: wake.wakeAt, dueAt })
      .onConflictDoUpdate({
        target: [rateLimitWakeRetries.sessionId, rateLimitWakeRetries.wakeAt],
        set: { dueAt },
      })
      .run();
  });
};

export const takeWake = (storage: DurableObjectStorage, { sessionId, wakeAt }: DueWake): boolean =>
  durableDb(storage, {})
    .delete(rateLimitWakes)
    .where(and(eq(rateLimitWakes.sessionId, sessionId), eq(rateLimitWakes.wakeAt, wakeAt)))
    .returning({ sessionId: rateLimitWakes.sessionId })
    .get() !== undefined;

export const cancelWakes = (storage: DurableObjectStorage, sessionId: string): void => {
  durableDb(storage, {}).delete(rateLimitWakes).where(eq(rateLimitWakes.sessionId, sessionId)).run();
};

export const wakePrompt = ({ action, refusedAt, wakeAt }: DueWake): string =>
  `Tumpel refused your ${action} at ${refusedAt} because the tenant sent more writing requests in a minute than its limit allows, and nothing of it was written. The window reset at ${wakeAt}, so send it again now.`;
