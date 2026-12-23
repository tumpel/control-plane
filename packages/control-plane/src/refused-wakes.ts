import { z } from "zod";
import { inFlight, type SessionRecord, type TenantRecords, type TurnRecord } from "./tenant-records.ts";

const WAKE_NAMES_KEPT = 10;

const RefusedWakesSchema = z.strictObject({
  wakeNames: z.array(z.string()).default([]),
  notice: z.strictObject({ turnId: z.string(), wakeNames: z.array(z.string()) }).optional(),
});
type RefusedWakes = z.infer<typeof RefusedWakesSchema>;
type Notice = NonNullable<RefusedWakes["notice"]>;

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

const carries = ({ turnId, details }: TurnRecord, notice: Notice): boolean =>
  [turnId, ...details.foldedTurnIds].includes(notice.turnId);

export const keepRefusedWake = (
  records: TenantRecords,
  { sessionId, turnId }: { sessionId: string; turnId: string },
  wakeName: string,
): void => {
  const { wakeNames, notice } = refusedWakesOf(records.presentSession(sessionId));
  const others = (names: string[]): string[] => names.filter((name) => name !== wakeName);
  const turn = records.turn(turnId);
  const listed = notice?.wakeNames.includes(wakeName) === true && turn !== null && carries(turn, notice);
  if (wakeNames.includes(wakeName) && !listed) return;
  store(records, sessionId, {
    wakeNames: [...others(wakeNames), wakeName].slice(-WAKE_NAMES_KEPT),
    notice: listed ? { ...notice, wakeNames: others(notice.wakeNames) } : notice,
  });
};

export const wakeAccepted = (records: TenantRecords, sessionId: string, wakeName: string): void =>
  dropNames(records, sessionId, [wakeName]);

export const forgetRefusedWakes = (records: TenantRecords, sessionId: string): void => {
  records.updateSession(sessionId, { refusedWakes: "{}" });
};

export const refusedWakeNames = (records: TenantRecords, sessionId: string): string[] =>
  refusedWakesOf(records.presentSession(sessionId)).wakeNames;

export const noticeQueued = (records: TenantRecords, sessionId: string, notice: Notice): void => {
  store(records, sessionId, { ...refusedWakesOf(records.presentSession(sessionId)), notice });
};

export const noticeOf = (records: TenantRecords, sessionId: string, turnId: string): Notice | undefined => {
  const { notice } = refusedWakesOf(records.presentSession(sessionId));
  return notice?.turnId === turnId ? notice : undefined;
};

export const waitingNotice = (records: TenantRecords, sessionId: string): TurnRecord | null => {
  const { notice } = refusedWakesOf(records.presentSession(sessionId));
  const turn = notice === undefined ? null : records.turn(notice.turnId);
  return turn !== null && inFlight(turn) ? turn : null;
};

export const noticeCompleted = (records: TenantRecords, turn: TurnRecord): void => {
  const { notice } = refusedWakesOf(records.presentSession(turn.sessionId));
  if (notice !== undefined && carries(turn, notice)) dropNames(records, turn.sessionId, notice.wakeNames);
};

export const refusedWakesPrompt = (wakeNames: readonly string[]): string =>
  `Tumpel refused the wake-up triggers you asked for under ${wakeNames.join(", ")}, because they went past a limit on wake-up triggers, and your turn ended without them. This lists the last ${WAKE_NAMES_KEPT} names at most. Those calls changed nothing. Unless you have set another trigger since, nothing wakes this session for what they asked. Look now at what you were waiting for. If you still have to wait, set the triggers again with a list that fits, or set a Schedule trigger, which no limit counts, and look again then. Tumpel sends no other notice when this turn is refused again.`;
