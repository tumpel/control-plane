import { and, eq, lte } from "drizzle-orm";
import { durableDb } from "./db/client.ts";
import { rateLimitWakes, sessions } from "./db/tenant-schema.ts";

export type RateLimitWaker = { sessionId: string; action: string };

export type DueWake = { sessionId: string; wakeAt: string; action: string; refusedAt: string; principalId: string };

export const storeWake = (
  storage: DurableObjectStorage,
  { sessionId, action }: RateLimitWaker,
  refusedAt: string,
  wakeAt: string,
): void => {
  storage.sql.exec(
    `INSERT INTO rate_limit_wakes (session_id, wake_at, action, refused_at)
    SELECT session_id, ?, ?, ? FROM sessions WHERE session_id = ?
    ON CONFLICT DO NOTHING`,
    wakeAt,
    action,
    refusedAt,
    sessionId,
  );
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
    .where(lte(rateLimitWakes.wakeAt, now))
    .orderBy(rateLimitWakes.wakeAt)
    .all();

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
