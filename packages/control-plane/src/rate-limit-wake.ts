import type { SessionDetails, SessionRecord, TenantRecords } from "./tenant-records.ts";

export type DueWake = SessionDetails["rateLimitWakes"][number] & { sessionId: string; principalId: string };

const dueAtOf = ({ dueAt, wakeAt }: DueWake): string => dueAt ?? wakeAt;

export const dueWakes = (sessions: SessionRecord[], now: string): DueWake[] =>
  sessions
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

export const takeWake = (records: TenantRecords, wake: DueWake): boolean => {
  const taken = replaceWake(records, wake, () => []);
  if (taken) records.mayRest(wake.sessionId);
  return taken;
};

export const wakePrompt = ({ action, refusedAt }: DueWake): string =>
  `Tumpel refused your ${action} at ${refusedAt} because your session passed its hard limit for writes, and nothing of it was written. It fits again by now, so send it again if you did not do so yet.`;
