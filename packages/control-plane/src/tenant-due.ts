import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import type { SessionRecord } from "./tenant-records.ts";
import type { ScheduleWhen } from "./tenant-schedules.ts";
import { SEND_TIMEOUT_MS, workUnsent } from "./tenant-work.ts";
import { within } from "./within.ts";
import type { Clock, DueWork } from "./work.ts";

type NoteStorage = Pick<DurableObjectStorage, "kv">;
type Note = { name: string; change: { kind: "Schedule"; timing: ScheduleWhen; work: DueWork } | { kind: "Cancel" } };
type Due = { work: DueWork; at: number };

const NOTES_AT_ONCE = 25;
const NOTES = "unsentWork/CLOCK/";
const KEEPS_HOSTLESS = "clockKeepsHostless";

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
  private telling: Promise<void> | null = null;

  constructor(storage: () => NoteStorage) {
    this.storage = storage;
  }

  keepsHostless(): boolean {
    return keepsHostless(this.storage());
  }

  keepHostless(keeps: boolean): void {
    this.storage().kv.put(KEEPS_HOSTLESS, keeps);
  }

  schedule(work: DueWork, timing: ScheduleWhen): void {
    this.note({ name: nameOf(work), change: { kind: "Schedule", timing, work } });
  }

  scheduleAt(work: DueWork, at: number): void {
    this.schedule(work, { kind: "At", at: new Date(at).toISOString() });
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
      .catch(workUnsent("the clock did not take the times of this change"))
      .finally(() => {
        this.telling = null;
      });
    await this.telling;
  }

  private note(note: Note): void {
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
      const { timing, work } = change;
      const answer = await clock.schedule({ tenantId, name, timing, work });
      if ("kind" in answer) console.error(`ScheduleRefused: tenant ${tenantId}: ${answer.detail}`);
    }
    const { kv } = this.storage();
    if (JSON.stringify(kv.get(`${NOTES}${name}`)) === JSON.stringify(note)) kv.delete(`${NOTES}${name}`);
  }
}
