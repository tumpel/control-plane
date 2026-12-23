import { z } from "zod";
import { inFlight, type SessionRecord, type TenantRecords, type TurnRecord } from "./tenant-records.ts";

const WAKE_NAMES_KEPT = 10;

const RefusedWakesSchema = z.strictObject({
  wakeNames: z.array(z.string()).default([]),
  notice: z.strictObject({ turnId: z.string(), wakeNames: z.array(z.string()) }).optional(),
});
type RefusedWakes = z.infer<typeof RefusedWakesSchema>;

const refusedWakesOf = ({ refusedWakes }: SessionRecord): RefusedWakes =>
  RefusedWakesSchema.parse(JSON.parse(refusedWakes));

const store = (records: TenantRecords, sessionId: string, refused: RefusedWakes): void => {
  records.updateSession(sessionId, { refusedWakes: JSON.stringify(refused) });
};

const dropNames = (records: TenantRecords, sessionId: string, dropped: readonly string[]): void => {
  const refused = refusedWakesOf(records.presentSession(sessionId));
  const wakeNames = refused.wakeNames.filter((wakeName) => !dropped.includes(wakeName));
  if (wakeNames.length < refused.wakeNames.length) store(records, sessionId, { ...refused, wakeNames });
};

export const wakeRefused = (
  records: TenantRecords,
  { sessionId, turnId }: { sessionId: string; turnId: string },
  wakeName: string,
): void => {
  const refused = refusedWakesOf(records.presentSession(sessionId));
  const { wakeNames, notice } = refused;
  if (notice?.turnId === turnId && records.presentTurn(turnId).details.foldedTurnIds.length === 0) return;
  if (wakeNames.includes(wakeName) || wakeNames.length === WAKE_NAMES_KEPT) return;
  store(records, sessionId, { ...refused, wakeNames: [...wakeNames, wakeName] });
};

export const wakeAccepted = (records: TenantRecords, sessionId: string, wakeName: string): void =>
  dropNames(records, sessionId, [wakeName]);

export const forgetRefusedWakes = (records: TenantRecords, sessionId: string): void => {
  records.updateSession(sessionId, { refusedWakes: "{}" });
};

export const untoldWakes = (records: TenantRecords, sessionId: string): string[] => {
  const { wakeNames, notice } = refusedWakesOf(records.presentSession(sessionId));
  const noticeTurn = notice === undefined ? null : records.turn(notice.turnId);
  return noticeTurn !== null && inFlight(noticeTurn) ? [] : wakeNames;
};

export const noticeQueued = (
  records: TenantRecords,
  sessionId: string,
  notice: NonNullable<RefusedWakes["notice"]>,
): void => {
  store(records, sessionId, { ...refusedWakesOf(records.presentSession(sessionId)), notice });
};

export const noticeOf = (records: TenantRecords, { sessionId, turnId }: TurnRecord): RefusedWakes["notice"] => {
  const { notice } = refusedWakesOf(records.presentSession(sessionId));
  return notice?.turnId === turnId ? notice : undefined;
};

export const noticeStarted = (records: TenantRecords, { sessionId, turnId, details }: TurnRecord): void => {
  const { notice } = refusedWakesOf(records.presentSession(sessionId));
  if (notice === undefined || ![turnId, ...details.foldedTurnIds].includes(notice.turnId)) return;
  dropNames(records, sessionId, notice.wakeNames);
};

export const refusedWakesPrompt = (wakeNames: readonly string[]): string =>
  `Tumpel refused the wake-up triggers you asked for under ${wakeNames.join(", ")}, because they went past a limit on wake-up triggers, and your turn ended without them. This lists at most ${WAKE_NAMES_KEPT} names. Those calls changed nothing, so nothing wakes this session for what they asked. Look now at what you were waiting for. If you still have to wait, set the triggers again with a list that fits, or set a Schedule trigger, which no limit counts, and look again then. Tumpel sends no other notice when this turn is refused again.`;
