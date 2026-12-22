import type { SessionDetails, TenantRecords } from "./tenant-records.ts";

export type RateLimitWaker = { sessionId: string; turnId: string; action: string };

export type DueWake = SessionDetails["rateLimitWakes"][number] & { sessionId: string; principalId: string };

export const storeWake = (
  records: TenantRecords,
  { sessionId, turnId, action }: RateLimitWaker,
  refusedAt: string,
  wakeAt: string,
): void => {
  const session = records.session(sessionId);
  if (session === null || session.state === "Stopping" || session.state === "Archived") return;
  if (records.turn(turnId)?.details.failure?.reason === "Cancelled") return;
  const { rateLimitWakes } = session.details;
  if (rateLimitWakes.some((wake) => wake.wakeAt === wakeAt)) return;
  const wakes = [...rateLimitWakes, { wakeAt, action, refusedAt, attempts: 0 }];
  records.updateSession(sessionId, { details: { rateLimitWakes: wakes } });
};

const dueAtOf = ({ dueAt, wakeAt }: DueWake): string => dueAt ?? wakeAt;

export const dueWakes = (records: TenantRecords, now: string): DueWake[] =>
  records
    .openSessions()
    .flatMap(({ sessionId, principalId, details }) =>
      details.rateLimitWakes.map((wake) => ({ ...wake, sessionId, principalId })),
    )
    .filter((wake) => dueAtOf(wake) <= now)
    .sort((a, b) => (dueAtOf(a) < dueAtOf(b) ? -1 : 1));

const replaceWake = (
  records: TenantRecords,
  wake: DueWake,
  replace: (held: SessionDetails["rateLimitWakes"][number]) => SessionDetails["rateLimitWakes"],
): boolean => {
  const wakes = records.session(wake.sessionId)?.details.rateLimitWakes ?? [];
  if (!wakes.some(({ wakeAt }) => wakeAt === wake.wakeAt)) return false;
  const rateLimitWakes = wakes.flatMap((held) => (held.wakeAt === wake.wakeAt ? replace(held) : [held]));
  records.updateSession(wake.sessionId, { details: { rateLimitWakes } });
  return true;
};

export const retryWake = (records: TenantRecords, wake: DueWake, dueAt: string): void => {
  replaceWake(records, wake, (held) => [{ ...held, attempts: wake.attempts + 1, dueAt }]);
};

export const takeWake = (records: TenantRecords, wake: DueWake): boolean => replaceWake(records, wake, () => []);

export const wakePrompt = ({ action, refusedAt, wakeAt }: DueWake): string =>
  `Tumpel refused your ${action} at ${refusedAt} because the tenant sent more writing requests in a minute than its limit allows, and nothing of it was written. The window reset at ${wakeAt}, so send it again now.`;
