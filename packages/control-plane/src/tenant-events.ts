import {
  type FollowEventsResultSchema,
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
type Page = Extract<Listed, { kind: "Read" }>["page"];
type EventCursor = z.infer<typeof FollowEventsResultSchema>;

export { EVENT_RETENTION_MS } from "./tenant-records.ts";
export const PAGE_SIZE = 100;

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
  const { sessionId, triggerId } = input;
  const names: readonly unknown[] = input.events;
  const matches = ({ payload, sessionId: about }: StoredEvent): boolean =>
    (names.length === 0 || names.includes(payload.event)) &&
    (sessionId === null || about === sessionId) &&
    (triggerId === null || payload.triggerId === triggerId);
  const events: Page["events"] = [];
  for (const event of records.eventsAfter(after)) {
    if (!matches(event)) continue;
    events.push(tenantEvent(input.tenantId, event));
    if (events.length === PAGE_SIZE) return { kind: "Read", page: { events, lastEventId: event.eventId } };
  }
  return { kind: "Read", page: { events, lastEventId: Math.max(cursor.lastEventId, after) } };
};

export const tenantEvent = (tenantId: string, { payload, eventId, createdAt }: StoredEvent): TenantEvent =>
  TenantEventSchema.parse({ ...storedEvent(payload), eventId, tenantId, createdAt });
