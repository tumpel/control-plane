import { eq, lte } from "drizzle-orm";
import { durableDb } from "./db/client.ts";
import { rateLimitWakes, sessions } from "./db/tenant-schema.ts";

export type DueWake = { sessionId: string; operation: string; refusedAt: string; wakeAt: string; principalId: string };

export const storeWake = (
  storage: DurableObjectStorage,
  sessionId: string,
  operation: string,
  refusedAt: string,
  wakeAt: string,
): void => {
  durableDb(storage, {})
    .insert(rateLimitWakes)
    .values({ sessionId, operation, refusedAt, wakeAt })
    .onConflictDoNothing()
    .run();
};

export const dueWakes = (storage: DurableObjectStorage, now: string): DueWake[] =>
  durableDb(storage, {})
    .select({
      sessionId: rateLimitWakes.sessionId,
      operation: rateLimitWakes.operation,
      refusedAt: rateLimitWakes.refusedAt,
      wakeAt: rateLimitWakes.wakeAt,
      principalId: sessions.principalId,
    })
    .from(rateLimitWakes)
    .innerJoin(sessions, eq(sessions.sessionId, rateLimitWakes.sessionId))
    .where(lte(rateLimitWakes.wakeAt, now))
    .orderBy(rateLimitWakes.wakeAt)
    .all();

export const takeWake = (storage: DurableObjectStorage, sessionId: string): boolean =>
  durableDb(storage, {})
    .delete(rateLimitWakes)
    .where(eq(rateLimitWakes.sessionId, sessionId))
    .returning({ sessionId: rateLimitWakes.sessionId })
    .get() !== undefined;

export const wakePrompt = ({ operation, refusedAt, wakeAt }: DueWake): string =>
  `Tumpel refused your ${operation} write at ${refusedAt} because the tenant sent more writing requests in a minute than its limit allows, and nothing of it was written. The window reset at ${wakeAt}, so send it again now.`;
