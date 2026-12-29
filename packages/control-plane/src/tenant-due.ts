import type { DurableObjectStorage, Queue } from "@cloudflare/workers-types/index.ts";
import { newOrderedId } from "./id.ts";
import type { SessionRecord } from "./tenant-records.ts";
import type { ScheduleWhen } from "./tenant-schedules.ts";
import type { Sent } from "./tenant-sessions.ts";
import { ClockUnsent, SEND_TIMEOUT_MS, workUnsent } from "./tenant-work.ts";
import { within } from "./within.ts";
import type { Clock, DueWork, WorkMessage } from "./work.ts";

export type Ring = { only: string; dueAt: string; lastTry: boolean };

type NoteStorage = Pick<DurableObjectStorage, "kv">;
type Change = { kind: "Schedule"; timing: ScheduleWhen; dueAt: string; work: DueWork } | { kind: "Cancel" };
type Note = { id: string; name: string; change: Change };
type Due = { work: DueWork; at: number };

const NOTES_AT_ONCE = 25;
const NOTES = "unsentWork/CLOCK/";
const HANDED_OVER_BY = "clockHandedOverBy";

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
  const { due, resend } = details;
  return [
    ...(due === undefined ? [] : [{ work: { type: "SessionStepDue" as const, sessionId }, at: due.dueAt }]),
    ...(resend === undefined
      ? []
      : [{ work: { type: "ResendDue" as const, sessionId }, at: Date.parse(resend.resendAt) }]),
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

export class ClockNotes {
  private readonly storage: () => NoteStorage;
  private telling: Promise<void> | null = null;

  constructor(storage: () => NoteStorage) {
    this.storage = storage;
  }

  handedOverBy(versionId: string): boolean {
    return this.storage().kv.get<string>(HANDED_OVER_BY) === versionId;
  }

  handOverBy(versionId: string): void {
    this.storage().kv.put(HANDED_OVER_BY, versionId);
  }

  schedule(work: DueWork, timing: ScheduleWhen, dueAt: string): void {
    this.note(nameOf(work), { kind: "Schedule", timing, dueAt, work });
  }

  scheduleAt(work: DueWork, at: number): void {
    const dueAt = new Date(at).toISOString();
    this.schedule(work, { kind: "At", at: dueAt }, dueAt);
  }

  cancel(work: DueWork): void {
    this.note(nameOf(work), { kind: "Cancel" });
  }

  private owesClock(): boolean {
    return this.notes().length > 0;
  }

  untoldTimes(): number[] {
    return this.notes().flatMap(({ change }) => (change.kind === "Schedule" ? [Date.parse(change.dueAt)] : []));
  }

  async tell(clock: Clock, tenantId: string): Promise<void> {
    if (this.telling !== null) await this.telling;
    if (!this.owesClock()) return;
    this.telling ??= this.tellAll(clock, tenantId)
      .catch(workUnsent("the clock did not take the times of this change", ClockUnsent))
      .finally(() => {
        this.telling = null;
      });
    await this.telling;
  }

  async passOn(queue: Queue<WorkMessage>, tenantId: string): Promise<void> {
    const [work] = this.notes().flatMap(({ change }) => (change.kind === "Schedule" ? [change.work] : []));
    if (work === undefined) return;
    const workId = `${nameOf(work)}/${new Date().toISOString()}`;
    await within(SEND_TIMEOUT_MS, "the work queue", queue.send({ workId, tenantId, work })).catch(
      workUnsent("neither the clock nor the queue took the times of this change"),
    );
  }

  private notes(): Note[] {
    return [...this.storage().kv.list<Note>({ prefix: NOTES })].map(([, note]) => note);
  }

  private note(name: string, change: Change): void {
    this.storage().kv.put<Note>(`${NOTES}${name}`, { id: newOrderedId(), name, change });
  }

  private settle({ id, name }: Note): void {
    const { kv } = this.storage();
    if (kv.get<Note>(`${NOTES}${name}`)?.id === id) kv.delete(`${NOTES}${name}`);
  }

  private async tellAll(clock: Clock, tenantId: string): Promise<void> {
    const notes = this.notes();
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
    const { id, name, change } = note;
    if (change.kind === "Cancel") await clock.cancel({ tenantId, name, change: id });
    else {
      const { timing, dueAt, work } = change;
      const answer = await clock.schedule({ tenantId, name, timing, work, dueAt, change: id });
      if ("kind" in answer) throw new Error(answer.detail);
    }
    this.settle(note);
  }
}
