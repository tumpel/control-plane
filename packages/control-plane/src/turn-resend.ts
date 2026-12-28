import type { TenantRecords, TurnRecord } from "./tenant-records.ts";

export type DueResend = { turn: TurnRecord; attempts: number };

export const pendingResend = (records: TenantRecords, { sessionId, turnId }: TurnRecord): boolean =>
  records.session(sessionId)?.details.resend?.turnId === turnId;

export const dueResends = (records: TenantRecords, now: string, only?: string): DueResend[] =>
  (only === undefined ? records.openSessions() : records.sessions([only]))
    .flatMap(({ details: { resend } }) => (resend === undefined || resend.resendAt > now ? [] : [resend]))
    .sort((a, b) => (a.resendAt < b.resendAt ? -1 : 1))
    .map(({ turnId, attempts }) => ({ turn: records.presentTurn(turnId), attempts }));

export const retryResend = (records: TenantRecords, { turn, attempts }: DueResend, resendAt: string): void => {
  if (!pendingResend(records, turn)) return;
  const resend = { turnId: turn.turnId, resendAt, attempts: attempts + 1 };
  records.updateSession(turn.sessionId, { details: { resend } });
};

export const takeResend = (records: TenantRecords, turn: TurnRecord): boolean => {
  if (!pendingResend(records, turn)) return false;
  records.updateSession(turn.sessionId, { details: { resend: undefined } });
  records.mayRest(turn.sessionId);
  return true;
};
