import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import type { SessionRecord } from "./tenant-records.ts";
import type { ScheduleWhen } from "./tenant-schedules.ts";
import type { Sent } from "./tenant-sessions.ts";
import { SEND_TIMEOUT_MS, workUnsent } from "./tenant-work.ts";
import { within } from "./within.ts";
import type { Clock, DueWork } from "./work.ts";

export type Ring = { only: string; lastTry: boolean };

type NoteStorage = Pick<DurableObjectStorage, "kv">;
type Change = { kind: "Schedule"; timing: ScheduleWhen; dueAt: string; work: DueWork } | { kind: "Cancel" };
type Note = { name: string; change: Change };
type Due = { work: DueWork; at: number };

const NOTES_AT_ONCE = 25;
const NOTES = "unsentWork/CLOCK/";
const KEEPS_HOSTLESS = "clockKeepsHostless";
const UNTOLD = "the clock did not take the times of this change";

export const clockUntold = (error: unknown): error is Error =>
  error instanceof Error && error.message.startsWith(UNTOLD);

export const tryAgainLater = (ring: Ring | undefined, sent: Sent): void => {
  if (ring === undefined || ring.lastTry) return;
  const hostAway =
    sent.kind === "Unplaced" && sent.refusal === undefined && sent.hosts.every(({ reason }) => reason === "NotOnline");
  if (hostAway) throw new Error("no host answers now");
  if (sent.kind === "Draining") throw new Error("a deploy is in progress");
};

const nameOf = (work: DueWork): string => {
  switch (work.type) {
    case "TriggerDue":
      return `trigger/${work.triggerId}`;
    case "SessionStepDue":
      return `session-step/${work.sessionId}`;
    case "ResendDue":
      return `resend/${work.sessionId}`;
    case "LimitWakeDue":
      return `limit-wake/${work.sessionId}`;
    case "SubscriptionDue":
      return `subscription/${work.subscriptionId}`;
    case "HostDrainDue":
      return `host-drain/${work.hostId}`;
    case "KeyReadDue":
      return `key-read/${work.prebuildConfigurationId}`;
  }
};

const sessionDues = ({ sessionId, details }: SessionRecord): Due[] => {
  const { due, resend, rateLimitWakes } = details;
  return [
    ...(due === undefined ? [] : [{ work: { type: "SessionStepDue" as const, sessionId }, at: due.dueAt }]),
    ...(resend === undefined
      ? []
      : [{ work: { type: "ResendDue" as const, sessionId }, at: Date.parse(resend.resendAt) }]),
    ...rateLimitWakes.map(({ dueAt, wakeAt }) => ({
      work: { type: "LimitWakeDue" as const, sessionId },
      at: Date.parse(dueAt ?? wakeAt),
    })),
  ];
};

export const changedDues = (before: SessionRecord | null, session: SessionRecord, now: number): Due[] => {
  if (before === null) return sessionDues(session);
  const known = sessionDues(before);
  const freed = before.details.openTurnIds.length > 0 && session.details.openTurnIds.length === 0;
  return sessionDues(session).filter(
    ({ work, at }) => (freed && at <= now) || !known.some((each) => each.work.type === work.type && each.at === at),
  );
};

export const keepsHostless = ({ kv }: NoteStorage): boolean => kv.get<boolean>(KEEPS_HOSTLESS) === true;

export class ClockNotes {
  private readonly storage: () => NoteStorage;
  private readonly passed: (workId: string, work: DueWork) => void;
  private telling: Promise<void> | null = null;
  private notes = 0;

  constructor(storage: () => NoteStorage, passed: (workId: string, work: DueWork) => void) {
    this.storage = storage;
    this.passed = passed;
  }

  noted(): number {
    return this.notes;
  }

  keepsHostless(): boolean {
    return keepsHostless(this.storage());
  }

  keepHostless(keeps: boolean): void {
    this.storage().kv.put(KEEPS_HOSTLESS, keeps);
  }

  schedule(work: DueWork, timing: ScheduleWhen, dueAt: string): void {
    this.note({ name: nameOf(work), change: { kind: "Schedule", timing, dueAt, work } });
  }

  scheduleAt(work: DueWork, at: number): void {
    const dueAt = new Date(at).toISOString();
    this.schedule(work, { kind: "At", at: dueAt }, dueAt);
  }

  cancel(work: DueWork): void {
    this.note({ name: nameOf(work), change: { kind: "Cancel" } });
  }

  untold(): boolean {
    return [...this.storage().kv.list({ prefix: NOTES, limit: 1 })].length > 0;
  }

  async tell(clock: Clock, tenantId: string): Promise<void> {
    if (this.telling !== null) await this.telling;
    if (!this.untold()) return;
    this.telling ??= this.tellAll(clock, tenantId)
      .catch(workUnsent(UNTOLD))
      .finally(() => {
        this.telling = null;
      });
    await this.telling;
  }

  private note(note: Note): void {
    this.notes += 1;
    this.storage().kv.put<Note>(`${NOTES}${note.name}`, note);
  }

  private async tellAll(clock: Clock, tenantId: string): Promise<void> {
    const notes = [...this.storage().kv.list<Note>({ prefix: NOTES })].map(([, note]) => note);
    for (let start = 0; start < notes.length; start += NOTES_AT_ONCE) {
      const told = await Promise.allSettled(
        notes
          .slice(start, start + NOTES_AT_ONCE)
          .map((note) => within(SEND_TIMEOUT_MS, "the clock", this.tellOne(clock, tenantId, note))),
      );
      for (const each of told) if (each.status === "rejected") throw each.reason;
    }
  }

  private async tellOne(clock: Clock, tenantId: string, note: Note): Promise<void> {
    const { name, change } = note;
    if (change.kind === "Cancel") await clock.cancel({ tenantId, name });
    else {
      const { timing, dueAt, work } = change;
      const answer = await clock.schedule({ tenantId, name, timing, work });
      if ("kind" in answer) throw new Error(answer.detail);
      if (Date.parse(dueAt) < Date.parse(answer.nextAt)) this.passed(`${name}/${dueAt}`, work);
    }
    const { kv } = this.storage();
    if (JSON.stringify(kv.get(`${NOTES}${name}`)) === JSON.stringify(note)) kv.delete(`${NOTES}${name}`);
  }
}
