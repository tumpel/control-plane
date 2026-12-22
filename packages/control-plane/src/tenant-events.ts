import {
  type FollowEventsResultSchema,
  type ListEventsInputSchema,
  type ListEventsResultSchema,
  TenantEventSchema,
} from "@tumpel/schemas";
import { and, eq, exists, gt, lt, min, type SQL, sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { z } from "zod";
import { storedEvent } from "./bounded-detail.ts";
import { type DurableStorage, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { inJsonList } from "./db/values.ts";
import { UNNAMED_MODEL } from "./persona-model.ts";

type TenantEvent = z.infer<typeof TenantEventSchema>;

type Envelope = "eventId" | "tenantId" | "createdAt";
export type NewTenantEvent = TenantEvent extends infer E ? (E extends TenantEvent ? Omit<E, Envelope> : never) : never;
export type ListEventsInput = z.infer<typeof ListEventsInputSchema>;
export type Listed = z.infer<typeof ListEventsResultSchema>["listed"];
type EventCursor = z.infer<typeof FollowEventsResultSchema>;

const { eventSessions, events, queuedStarts, sessionTags } = tenantSchema;

export const EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const PAGE_SIZE = 100;

const sqliteSequence = sqliteTable("sqlite_sequence", { name: text("name").notNull(), seq: integer("seq").notNull() });

const eventPayload = (path: string): SQL => sql`json_extract(${events.payload}, ${path})`;

export const appendEvent = (storage: DurableStorage, event: NewTenantEvent, now: number): number => {
  const db = durableDb(storage, tenantSchema);
  const row = db
    .insert(events)
    .values({
      payload: JSON.stringify(
        event.event === "StartRefused" && event.model === undefined
          ? { ...event, model: UNNAMED_MODEL, modelNamed: false }
          : event,
      ),
      createdAt: now,
    })
    .returning({ eventId: events.eventId })
    .get();
  if (row === undefined) throw new Error(`the events table returned no id for a ${event.event} event`);
  if ("sessionId" in event) {
    const { sessionId } = event;
    const queuedTags = db
      .select({ tags: sql`json_extract(${queuedStarts.input}, '$.tags')` })
      .from(queuedStarts)
      .where(eq(queuedStarts.sessionId, sessionId));
    const heldTags = db
      .select({ tags: sql`json_group_array(${sessionTags.tag})` })
      .from(sessionTags)
      .where(eq(sessionTags.sessionId, sessionId));
    db.insert(eventSessions)
      .values({ eventId: row.eventId, sessionId, tags: sql`COALESCE(${queuedTags}, ${heldTags})` })
      .run();
  }
  db.delete(events)
    .where(lt(events.createdAt, now - EVENT_RETENTION_MS))
    .run();
  return row.eventId;
};

export const endOfLog = (storage: DurableStorage): number =>
  durableDb(storage, tenantSchema)
    .select({ seq: sqliteSequence.seq })
    .from(sqliteSequence)
    .where(eq(sqliteSequence.name, "events"))
    .get()?.seq ?? 0;

export const oldestKept = (storage: DurableStorage, end: number): number =>
  durableDb(storage, tenantSchema)
    .select({ oldest: min(events.eventId) })
    .from(events)
    .get()?.oldest ?? end + 1;

export const eventCursor = (storage: DurableStorage, afterEventId: number | null): EventCursor => {
  const lastEventId = endOfLog(storage);
  if (afterEventId !== null) {
    const oldestEventId = oldestKept(storage, lastEventId);
    if (afterEventId < oldestEventId - 1) return { kind: "CursorExpired", oldestEventId, lastEventId };
  }
  return { kind: "Followed", lastEventId };
};

export const listEvents = (storage: DurableStorage, input: ListEventsInput): Listed => {
  const after = input.afterEventId;
  const cursor = eventCursor(storage, after);
  if (cursor.kind === "CursorExpired") return { kind: "CursorExpired", oldestEventId: cursor.oldestEventId };
  if (after === null) return { kind: "Read", page: { events: [], lastEventId: cursor.lastEventId } };
  const db = durableDb(storage, tenantSchema);
  const { sessionId, triggerId } = input;
  const rows = db
    .select()
    .from(events)
    .where(
      and(
        gt(events.eventId, after),
        input.events.length === 0 ? undefined : inJsonList(eventPayload("$.event"), input.events),
        sessionId === null
          ? undefined
          : exists(
              db
                .select({ eventId: eventSessions.eventId })
                .from(eventSessions)
                .where(and(eq(eventSessions.eventId, events.eventId), eq(eventSessions.sessionId, sessionId))),
            ),
        triggerId === null ? undefined : eq(eventPayload("$.triggerId"), triggerId),
      ),
    )
    .orderBy(events.eventId)
    .limit(PAGE_SIZE)
    .all();
  const page = rows.map((row) =>
    TenantEventSchema.parse({
      ...storedEvent(row.payload),
      eventId: row.eventId,
      tenantId: input.tenantId,
      createdAt: row.createdAt,
    }),
  );
  const last = rows.at(-1);
  const lastEventId =
    rows.length === PAGE_SIZE && last !== undefined ? last.eventId : Math.max(cursor.lastEventId, after);
  return { kind: "Read", page: { events: page, lastEventId } };
};
