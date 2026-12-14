import { and, eq, lte } from "drizzle-orm";
import { durableDb } from "./db/client.ts";
import { sessions, turnCallers, turnGoals, turnResends, turns } from "./db/tenant-schema.ts";

export type DueResend = {
  turnId: string;
  sessionId: string;
  prompt: string;
  goal: string | null;
  caller: string | null;
  principalId: string;
  attempts: number;
};

export const scheduleResend = (
  storage: DurableObjectStorage,
  turnId: string,
  sessionId: string,
  resendAt: string,
): void => {
  durableDb(storage, {}).insert(turnResends).values({ turnId, sessionId, resendAt }).run();
};

export const pendingResend = (storage: DurableObjectStorage, turnId: string): string | undefined =>
  durableDb(storage, {})
    .select({ resendAt: turnResends.resendAt })
    .from(turnResends)
    .where(eq(turnResends.turnId, turnId))
    .get()?.resendAt;

export const dueResends = (storage: DurableObjectStorage, now: string): DueResend[] =>
  durableDb(storage, {})
    .select({
      turnId: turnResends.turnId,
      sessionId: turnResends.sessionId,
      prompt: turns.prompt,
      goal: turnGoals.goal,
      caller: turnCallers.caller,
      principalId: sessions.principalId,
      attempts: turnResends.attempts,
    })
    .from(turnResends)
    .innerJoin(turns, eq(turns.turnId, turnResends.turnId))
    .innerJoin(sessions, eq(sessions.sessionId, turnResends.sessionId))
    .leftJoin(turnCallers, eq(turnCallers.turnId, turnResends.turnId))
    .leftJoin(turnGoals, eq(turnGoals.turnId, turnResends.turnId))
    .where(lte(turnResends.resendAt, now))
    .orderBy(turnResends.resendAt)
    .all();

export const retryResend = (
  storage: DurableObjectStorage,
  turnId: string,
  attempts: number,
  resendAt: string,
): void => {
  durableDb(storage, {})
    .update(turnResends)
    .set({ attempts: attempts + 1, resendAt })
    .where(and(eq(turnResends.turnId, turnId), eq(turnResends.attempts, attempts)))
    .run();
};

export const cancelResend = (storage: DurableObjectStorage, sessionId: string): void => {
  durableDb(storage, {}).delete(turnResends).where(eq(turnResends.sessionId, sessionId)).run();
};

export const takeResend = (storage: DurableObjectStorage, turnId: string): boolean =>
  durableDb(storage, {})
    .delete(turnResends)
    .where(eq(turnResends.turnId, turnId))
    .returning({ turnId: turnResends.turnId })
    .get() !== undefined;
