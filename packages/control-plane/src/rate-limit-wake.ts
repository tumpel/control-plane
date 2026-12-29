import type { SessionDetails, TenantRecords } from "./tenant-records.ts";

export type RateLimitWaker = { sessionId: string; turnId: string; action: string };

export type DueWake = SessionDetails["rateLimitWakes"][number] & { sessionId: string; principalId: string };

const SHORTEST_WAIT_MS = 60_000;

export const storeWake = (
  records: TenantRecords,
  { sessionId, turnId, action }: RateLimitWaker,
  now: number,
  retryAt: string,
): void => {
  const session = records.session(sessionId);
  if (session === null || session.state === "Stopping" || session.state === "Archived") return;
  if (records.turn(turnId)?.details.failure?.reason === "Cancelled") return;
  const { rateLimitWakes } = session.details;
  if (rateLimitWakes.length > 0) return;
  const refusedAt = new Date(now).toISOString();
  const wakeAt = new Date(Math.max(Date.parse(retryAt), now + SHORTEST_WAIT_MS)).toISOString();
  records.updateSession(sessionId, {
    details: { rateLimitWakes: [{ wakeAt, action, refusedAt, attempts: 0 }] },
  });
};

export const dueWake = (records: TenantRecords, sessionId: string, now: string): DueWake | null => {
  const session = records.session(sessionId);
  const wake = session?.details.rateLimitWakes.find(({ dueAt, wakeAt }) => (dueAt ?? wakeAt) <= now);
  return session === null || wake === undefined ? null : { ...wake, sessionId, principalId: session.principalId };
};

export const takeWake = (records: TenantRecords, { sessionId, wakeAt }: DueWake): boolean => {
  const wakes = records.session(sessionId)?.details.rateLimitWakes ?? [];
  if (!wakes.some((held) => held.wakeAt === wakeAt)) return false;
  records.updateSession(sessionId, { details: { rateLimitWakes: [] } });
  records.mayRest(sessionId);
  return true;
};

export const wakePrompt = ({ action, refusedAt }: DueWake): string =>
  `Tumpel refused your ${action} at ${refusedAt} because your session passed its hard limit for writes, and nothing of it was written. It fits again by now, so send it again if you did not do so yet.`;
