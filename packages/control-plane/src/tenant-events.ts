import {
  type FollowEventsResultSchema,
  LimitSignalSchema,
  type ListEventsInputSchema,
  type ListEventsResultSchema,
  TenantEventSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { storedEvent } from "./bounded-detail.ts";
import { UNNAMED_MODEL } from "./persona-model.ts";
import type { StoredEvent, TenantRecords } from "./tenant-records.ts";

type TenantEvent = z.infer<typeof TenantEventSchema>;

type Envelope = "eventId" | "tenantId" | "createdAt";
export type NewTenantEvent = TenantEvent extends infer E ? (E extends TenantEvent ? Omit<E, Envelope> : never) : never;
export type ListEventsInput = z.infer<typeof ListEventsInputSchema>;
export type Listed = z.infer<typeof ListEventsResultSchema>["listed"];
type EventCursor = z.infer<typeof FollowEventsResultSchema>;

export { EVENT_RETENTION_MS } from "./tenant-records.ts";
export const PAGE_SIZE = 100;
const LATEST_SIGNALS = 20;

export const storedPayload = (event: NewTenantEvent): Record<string, unknown> =>
  event.event === "StartRefused" && event.model === undefined
    ? { ...event, model: UNNAMED_MODEL, modelNamed: false }
    : event;

export const eventCursor = (records: TenantRecords, afterEventId: number | null): EventCursor => {
  const lastEventId = records.lastEventId();
  if (afterEventId !== null) {
    const oldestEventId = records.oldestEventId() ?? lastEventId + 1;
    if (afterEventId < oldestEventId - 1) return { kind: "CursorExpired", oldestEventId, lastEventId };
  }
  return { kind: "Followed", lastEventId };
};

export const listEvents = (records: TenantRecords, input: ListEventsInput): Listed => {
  const after = input.afterEventId;
  const cursor = eventCursor(records, after);
  if (cursor.kind === "CursorExpired") return { kind: "CursorExpired", oldestEventId: cursor.oldestEventId };
  if (after === null) return { kind: "Read", page: { events: [], lastEventId: cursor.lastEventId } };
  const filter = {
    names: input.events,
    sessionId: input.sessionId ?? undefined,
    triggerId: input.triggerId ?? undefined,
  };
  const stored = records.eventPage(after, filter, PAGE_SIZE);
  const last = stored.at(-1);
  const lastEventId =
    stored.length === PAGE_SIZE && last !== undefined ? last.eventId : Math.max(cursor.lastEventId, after);
  return { kind: "Read", page: { events: stored.map((event) => tenantEvent(input.tenantId, event)), lastEventId } };
};

export const tenantEvent = (tenantId: string, { payload, eventId, createdAt }: StoredEvent): TenantEvent =>
  TenantEventSchema.parse({ ...storedEvent(payload), eventId, tenantId, createdAt });

export const latestSignals = (records: TenantRecords, tenantId: string): z.infer<typeof LimitSignalSchema>[] =>
  records
    .latestEvents(["SoftLimitPassed", "UsageNearLimit"], LATEST_SIGNALS)
    .map(({ payload, eventId, createdAt }) => LimitSignalSchema.parse({ ...payload, eventId, tenantId, createdAt }));
