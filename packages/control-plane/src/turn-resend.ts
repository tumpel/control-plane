import type { TenantRecords, TurnRecord } from "./tenant-records.ts";

export const pendingResend = (records: TenantRecords, { sessionId, turnId }: TurnRecord): boolean =>
  records.session(sessionId)?.details.resend?.turnId === turnId;

export const dueResend = (records: TenantRecords, sessionId: string, now: string): TurnRecord | null => {
  const resend = records.session(sessionId)?.details.resend;
  return resend === undefined || resend.resendAt > now ? null : records.presentTurn(resend.turnId);
};

export const takeResend = (records: TenantRecords, turn: TurnRecord): boolean => {
  if (!pendingResend(records, turn)) return false;
  records.updateSession(turn.sessionId, { details: { resend: undefined } });
  records.mayRest(turn.sessionId);
  return true;
};
