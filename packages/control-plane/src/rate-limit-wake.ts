import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import { and, eq, lte, sql } from "drizzle-orm";
import { durableDb } from "./db/client.ts";
import { rateLimitWakes, sessions, turns } from "./db/tenant-schema.ts";

export type RateLimitWaker = { sessionId: string; turnId: string; action: string };

export type DueWake = { sessionId: string; wakeAt: string; action: string; refusedAt: string; principalId: string };

export const storeWake = (
  storage: DurableObjectStorage,
  { sessionId, turnId, action }: RateLimitWaker,
  refusedAt: string,
  wakeAt: string,
): void => {
  const db = durableDb(storage, {});
  db.insert(rateLimitWakes)
    .select(
      db
        .select({
          sessionId: turns.sessionId,
          wakeAt: sql<string>`${wakeAt}`.as("wake_at"),
          action: sql<string>`${action}`.as("action"),
          refusedAt: sql<string>`${refusedAt}`.as("refused_at"),
          dueAt: sql<string>`${wakeAt}`.as("due_at"),
        })
        .from(turns)
        .where(and(eq(turns.turnId, turnId), eq(turns.sessionId, sessionId), eq(turns.state, "Running"))),
    )
    .onConflictDoNothing()
    .run();
};

export const dueWakes = (storage: DurableObjectStorage, now: string): DueWake[] =>
  durableDb(storage, {})
    .select({
      sessionId: rateLimitWakes.sessionId,
      wakeAt: rateLimitWakes.wakeAt,
      action: rateLimitWakes.action,
      refusedAt: rateLimitWakes.refusedAt,
      principalId: sessions.principalId,
    })
    .from(rateLimitWakes)
    .innerJoin(sessions, eq(sessions.sessionId, rateLimitWakes.sessionId))
    .where(lte(rateLimitWakes.dueAt, now))
    .orderBy(rateLimitWakes.dueAt, rateLimitWakes.wakeAt)
    .all();

export const takeWake = (storage: DurableObjectStorage, { sessionId, wakeAt }: DueWake): boolean =>
  durableDb(storage, {})
    .delete(rateLimitWakes)
    .where(and(eq(rateLimitWakes.sessionId, sessionId), eq(rateLimitWakes.wakeAt, wakeAt)))
    .returning({ sessionId: rateLimitWakes.sessionId })
    .get() !== undefined;

export const deferWake = (storage: DurableObjectStorage, { sessionId, wakeAt }: DueWake, dueAt: string): void => {
  durableDb(storage, {})
    .update(rateLimitWakes)
    .set({ dueAt })
    .where(and(eq(rateLimitWakes.sessionId, sessionId), eq(rateLimitWakes.wakeAt, wakeAt)))
    .run();
};

export const cancelWakes = (storage: DurableObjectStorage, sessionId: string): void => {
  durableDb(storage, {}).delete(rateLimitWakes).where(eq(rateLimitWakes.sessionId, sessionId)).run();
};

export const wakePrompt = ({ action, refusedAt, wakeAt }: DueWake): string =>
  `Tumpel refused your ${action} at ${refusedAt} because the tenant sent more writing requests in a minute than its limit allows, and nothing of it was written. The window reset at ${wakeAt}, so send it again now.`;
