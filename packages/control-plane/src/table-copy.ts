import type { D1Database, R2Bucket } from "@cloudflare/workers-types/index.ts";
import { and, asc, desc, eq, getTableColumns, getTableName, gt, gte, lte, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { triggerRoutes } from "./db/central-schema.ts";
import { centralDb, type DurableDb } from "./db/client.ts";
import * as schema from "./db/tenant-schema.ts";
import { inJsonList, rowId } from "./db/values.ts";
import {
  EVENT_RETENTION_MS,
  PrebuildDetailsSchema,
  type SessionRecord,
  StoredEventSchema,
  type SubscriptionRecord,
  type TenantRecords,
  type TriggerFiring,
  type TurnRecord,
  toSubscriptionRecord,
  toTurnRecord,
} from "./tenant-records.ts";
import { transcriptPrefix } from "./transcript.ts";
import { wakeSchedule, wakeTrigger } from "./wake-records.ts";

const COPY_MIGRATION = "0165_tenant_records";
const PAGE_ROWS = 500;
const ROW = "row";

type Row = Record<string, unknown>;
type Rule<Now, Was> = { reason: string; fields?: readonly string[]; holds: (now: Now, was: Was) => boolean };
type Owner<Now> = {
  key: string;
  load: (ids: string[]) => [string, Now][];
  sessionOf?: (id: string) => string | null | undefined;
  gone?: (id: string, was: Row) => string | undefined | Promise<string | undefined>;
};
type Copy<Now, Was> = {
  place: (now: Now, was: Was) => object | undefined;
  later?: Rule<Now, Was>[];
  extra?: Record<string, SQL>;
  where?: SQL;
  leftBehind?: Record<string, string>;
};
type Finding = { row: string; id: string; fields: string[] };
type Page = {
  rows: number;
  next: string | null;
  later: (Finding & { reasons: string[] })[];
  different: Finding[];
};
type Compared = {
  table: SQLiteTable;
  side: "Old" | "New";
  leftBehind: Record<string, string>;
  page: (after: string) => Page | Promise<Page>;
};

export type TableCopyList = {
  copiedAt: number;
  tables: { table: string; side: Compared["side"]; leftBehind: Record<string, string> }[];
};
export type TableCopyPage = Page & { table: string };

export type TableCopySource = {
  tenantId: string;
  db: DurableDb<typeof schema>;
  central: D1Database;
  store: Pick<R2Bucket, "list">;
  records: TenantRecords;
  now: number;
};

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, each: unknown) =>
    typeof each === "object" && each !== null && !Array.isArray(each)
      ? Object.fromEntries(Object.entries(each).sort(([a], [b]) => (a < b ? -1 : 1)))
      : each,
  );

const same = (was: unknown, now: unknown): boolean => {
  if (typeof now === "boolean") return was === Number(now);
  if (typeof now === "object" && now !== null) return canonical(JSON.parse(String(was))) === canonical(now);
  return (was ?? null) === (now ?? null);
};

const differing = (was: Row, placed: object | undefined, skipped: readonly string[]): string[] =>
  placed === undefined
    ? [ROW]
    : Object.keys(was).filter((field) => !skipped.includes(field) && !same(was[field], Reflect.get(placed, field)));

const nextOf = (rows: readonly { row: unknown }[]): string | null =>
  rows.length < PAGE_ROWS ? null : String(rows.at(-1)?.row);

const StoredLayerSchema = z.object({
  layer: z.object({ storageKey: z.unknown(), base: z.unknown() }).optional(),
});
const UNREAD = { createdAt: "nothing ever read it, so it was not copied" };
const WAKES = sql`trigger_id IN (SELECT trigger_id FROM trigger_session_targets UNION SELECT trigger_id FROM trigger_handovers)`;

const comparedTables = (source: TableCopySource): { copiedAt: number; tables: Compared[] } => {
  const { tenantId, db, central, store, records } = source;
  const now = new Date(source.now).toISOString();
  const { appliedAt: copiedAt } = db.get<{ appliedAt: number }>(
    sql`SELECT applied_at AS "appliedAt" FROM __migrations WHERE name = ${COPY_MIGRATION}`,
  );
  const sessionWrote = ({ updatedAt, enteredAt, lastTurnAt }: SessionRecord): boolean =>
    Math.max(updatedAt, enteredAt, lastTurnAt) > copiedAt;
  const sessionIdWrote = (sessionId: string): boolean => {
    const session = records.session(sessionId);
    return session !== null && sessionWrote(session);
  };
  const turnWrote = ({ updatedAt, phaseAt }: TurnRecord): boolean => Math.max(updatedAt, phaseAt) > copiedAt;
  const oldSession = (sessionId: string) =>
    db.select().from(schema.sessions).where(eq(schema.sessions.sessionId, sessionId)).get();

  const whyGone = async <Now>(owner: Owner<Now>, id: string, was: Row): Promise<string | undefined> => {
    if (owner.sessionOf === undefined) return owner.gone?.(id, was);
    const sessionId = owner.sessionOf(id) ?? "";
    const session = oldSession(sessionId);
    if (session === undefined) return "OwnerGoneBeforeCopy";
    if (records.session(sessionId) !== null) return owner.gone?.(id, was);
    const { objects } = await store.list({ prefix: transcriptPrefix(tenantId, sessionId), limit: 1 });
    return session.lastLineSeq > 0 && objects.length === 0 ? "SessionDeleted" : undefined;
  };

  const into =
    <Now>(owner: Owner<Now>) =>
    <Old extends SQLiteTable>(table: Old, copy: Copy<Now, Old["$inferSelect"] & Row>): Compared => {
      const { place, later = [], extra = {}, where, leftBehind = {} } = copy;
      const page = async (after: string): Promise<Page> => {
        const rows = db
          .select({ ...getTableColumns(table), ...extra, row: rowId(table) })
          .from(table)
          .where(and(gt(rowId(table), Number(after)), where))
          .orderBy(asc(rowId(table)))
          .limit(PAGE_ROWS)
          .all() as (Old["$inferSelect"] & Row & { row: number })[];
        const owners = new Map(owner.load([...new Set(rows.map((was) => String(was[owner.key])))]));
        const result: Page = { rows: rows.length, next: nextOf(rows), later: [], different: [] };
        const gone: { was: Row; finding: Finding }[] = [];
        for (const was of rows) {
          const id = String(was[owner.key]);
          const finding = { row: String(was.row), id, fields: [ROW] };
          const held = owners.get(id);
          if (held === undefined) {
            gone.push({ was, finding });
            continue;
          }
          const fields = differing(was, place(held, was), ["row", owner.key]);
          if (fields.length === 0) continue;
          const rules = later.filter((rule) => rule.holds(held, was));
          const covers = (rule: Rule<Now, Old["$inferSelect"] & Row>, field: string): boolean =>
            rule.fields?.includes(field) ?? true;
          const unexplained = fields.filter((field) => !rules.some((rule) => covers(rule, field)));
          if (unexplained.length > 0) result.different.push({ ...finding, fields: unexplained });
          else {
            const reasons = rules.filter((rule) => fields.some((field) => covers(rule, field)));
            result.later.push({ ...finding, fields, reasons: [...new Set(reasons.map(({ reason }) => reason))] });
          }
        }
        for (const { was, finding } of gone) {
          const reason = await whyGone(owner, finding.id, was);
          if (reason === undefined) result.different.push(finding);
          else result.later.push({ ...finding, reasons: [reason] });
        }
        return result;
      };
      return { table, side: "Old", leftBehind, page };
    };

  const addedTo = (
    table: SQLiteTable,
    key: SQLiteColumn,
    { writtenAt, old, oldKey }: { writtenAt: SQLiteColumn; old: SQLiteTable; oldKey: SQLiteColumn },
  ): Compared => ({
    table,
    side: "New",
    leftBehind: {},
    page: (after) => {
      const rows = db
        .select({ row: sql<string>`${key}`, writtenAt: sql<number>`${writtenAt}` })
        .from(table)
        .where(gt(key, after))
        .orderBy(asc(key))
        .limit(PAGE_ROWS)
        .all();
      const ids = rows.map(({ row }) => row);
      const known = new Set(
        db
          .select({ id: sql<string>`${oldKey}` })
          .from(old)
          .where(inJsonList(oldKey, ids))
          .all()
          .map(({ id }) => id),
      );
      const added = rows
        .filter(({ row }) => !known.has(row))
        .map(({ row, writtenAt }) => ({ row, id: row, fields: [ROW], writtenAt }));
      return {
        rows: rows.length,
        next: nextOf(rows),
        later: added
          .filter(({ writtenAt }) => writtenAt > copiedAt)
          .map(({ writtenAt, ...finding }) => ({ ...finding, reasons: ["WrittenAfterCopy"] })),
        different: added.filter(({ writtenAt }) => writtenAt <= copiedAt).map(({ writtenAt, ...finding }) => finding),
      };
    },
  });

  const { sessions, subscriptionRecords, subscriptions, turnRecords, turns } = schema;
  const turnsOf = (ids: string[]): TurnRecord[] =>
    db.select().from(turnRecords).where(inJsonList(turnRecords.turnId, ids)).all().map(toTurnRecord);
  const inSession = into<SessionRecord>({
    key: "sessionId",
    load: (ids) => records.sessions(ids).map((session) => [session.sessionId, session]),
    sessionOf: (id) => id,
  });
  const inTurn = into<TurnRecord>({
    key: "turnId",
    load: (ids) => turnsOf(ids).map((turn) => [turn.turnId, turn]),
    sessionOf: (id) => db.select().from(turns).where(eq(turns.turnId, id)).get()?.sessionId,
  });
  const inSubscription = into<SubscriptionRecord>({
    key: "subscriptionId",
    load: (ids) =>
      db
        .select()
        .from(subscriptionRecords)
        .where(inJsonList(subscriptionRecords.subscriptionId, ids))
        .all()
        .map((row) => [row.subscriptionId, toSubscriptionRecord(row)]),
    sessionOf: (id) => db.select().from(subscriptions).where(eq(subscriptions.subscriptionId, id)).get()?.sessionId,
  });

  const { configurationPrebuilds, prebuildRecords } = schema;
  const buildOf = (row: typeof prebuildRecords.$inferSelect) => ({
    ...row,
    details: PrebuildDetailsSchema.parse(JSON.parse(row.details)),
  });
  const oldBuild = (id: string) =>
    db.select().from(configurationPrebuilds).where(eq(configurationPrebuilds.prebuildId, id)).get();
  const inPrebuild = into<ReturnType<typeof buildOf>>({
    key: "prebuildId",
    load: (ids) =>
      db
        .select()
        .from(prebuildRecords)
        .where(inJsonList(prebuildRecords.prebuildId, ids))
        .all()
        .map((row) => [row.prebuildId, buildOf(row)]),
    sessionOf: (id) => oldBuild(id)?.sessionId,
    gone: (id) => {
      const newer = and(
        eq(prebuildRecords.prebuildConfigurationId, oldBuild(id)?.prebuildConfigurationId ?? ""),
        eq(prebuildRecords.state, "Done"),
        gt(prebuildRecords.updatedAt, copiedAt),
      );
      return db.select().from(prebuildRecords).where(newer).get() === undefined ? undefined : "NewerBuildStored";
    },
  });

  const { eventPages, events } = schema;
  const inEvent = into<z.infer<typeof StoredEventSchema>>({
    key: "eventId",
    load: (ids) => {
      const eventIds = ids.map(Number);
      return db
        .select()
        .from(eventPages)
        .where(
          and(gte(eventPages.lastEventId, Math.min(...eventIds)), lte(eventPages.firstEventId, Math.max(...eventIds))),
        )
        .all()
        .flatMap((page) => z.array(StoredEventSchema).parse(JSON.parse(page.events)))
        .map((event) => [String(event.eventId), event]);
    },
    gone: (id) => {
      const event = db
        .select()
        .from(events)
        .where(eq(events.eventId, Number(id)))
        .get();
      const newest = db.select().from(eventPages).orderBy(desc(eventPages.firstEventId)).limit(1).get();
      if (event === undefined || newest === undefined) return undefined;
      return event.createdAt < newest.createdAt - EVENT_RETENTION_MS ? "EventExpired" : undefined;
    },
  });

  const { triggerAtSchedules, triggerFirings, triggerHandovers, triggers, triggerSessionTargets } = schema;
  const oldWake = (id: string) =>
    db
      .select({
        source: triggers.source,
        target: triggerSessionTargets.sessionId,
        handover: triggerHandovers.sessionId,
        at: triggerAtSchedules.at,
      })
      .from(triggers)
      .leftJoin(triggerSessionTargets, eq(triggerSessionTargets.triggerId, triggers.triggerId))
      .leftJoin(triggerHandovers, eq(triggerHandovers.triggerId, triggers.triggerId))
      .leftJoin(triggerAtSchedules, eq(triggerAtSchedules.triggerId, triggers.triggerId))
      .where(eq(triggers.triggerId, id))
      .get();
  type Wake = { trigger: ReturnType<typeof wakeTrigger>; schedule: ReturnType<typeof wakeSchedule> };
  const inWake = into<Wake>({
    key: "triggerId",
    load: (ids) =>
      ids.flatMap((id) => {
        const wake = { trigger: wakeTrigger(db, id), schedule: wakeSchedule(db, id) };
        return wake.trigger === null && wake.schedule === null ? [] : [[id, wake] satisfies [string, Wake]];
      }),
    sessionOf: (id) => {
      const wake = oldWake(id);
      return wake?.target ?? wake?.handover;
    },
    gone: async (id) => {
      const wake = oldWake(id);
      if (wake === undefined) return undefined;
      if (wake.target !== null && records.session(wake.target)?.state === "Archived") return "SessionArchived";
      if (wake.source === "Schedule") return wake.at !== null && wake.at <= now ? "ScheduleRan" : undefined;
      if (db.select().from(triggerFirings).where(eq(triggerFirings.triggerId, id)).get() !== undefined)
        return "WakeFired";
      if (wake.source !== "GitHub") return undefined;
      const route = await centralDb(central).select().from(triggerRoutes).where(eq(triggerRoutes.triggerId, id)).get();
      return route === undefined ? "WakeDeleted" : undefined;
    },
  });

  const sessionWentOn = { reason: "SessionWentOn", holds: sessionWrote };
  const turnWentOn = { reason: "TurnWentOn", holds: turnWrote };
  const turnSessionWentOn = {
    reason: "SessionWentOn",
    holds: ({ sessionId }: TurnRecord) => sessionIdWrote(sessionId),
  };
  const subscriptionWentOn = {
    reason: "SubscriptionWentOn",
    holds: ({ updatedAt, sessionId }: SubscriptionRecord) => updatedAt > copiedAt || sessionIdWrote(sessionId),
  };
  const buildWentOn = { reason: "BuildWentOn", holds: ({ updatedAt }: { updatedAt: number }) => updatedAt > copiedAt };
  const scheduleWentOn = {
    reason: "ScheduleWentOn",
    holds: ({ schedule }: Wake) =>
      schedule !== null &&
      Math.max(schedule.updatedAt, schedule.details.lastRun?.firedAt ?? 0, schedule.details.failure?.updatedAt ?? 0) >
        copiedAt,
  };
  const archivedSince = {
    reason: "SessionArchived",
    fields: [ROW],
    holds: (session: SessionRecord) => session.state === "Archived" && sessionWrote(session),
  };
  const dueHasPassed = (due: string | undefined): boolean => due !== undefined && due <= now;

  const newestAtCopy = (turnId: string | undefined): string | undefined => {
    const turn = turnId === undefined ? null : records.turn(turnId);
    return turn !== null && turn.createdAt > copiedAt ? newestAtCopy(turn.details.previousTurnId) : turnId;
  };
  const fired = ({ triggerId, deliveryId }: TriggerFiring): boolean => {
    const key = and(eq(triggerFirings.triggerId, triggerId), eq(triggerFirings.deliveryId, deliveryId));
    return db.select().from(triggerFirings).where(key).get() !== undefined;
  };
  const holdsName = (sessionId: string, name: string): boolean => {
    const { sessionRecordNames } = schema;
    const key = and(eq(sessionRecordNames.name, name), eq(sessionRecordNames.sessionId, sessionId));
    return db.select().from(sessionRecordNames).where(key).get() !== undefined;
  };
  const ownTags = (sessionId: string, tag: string): boolean => {
    const { sessionRecordTags } = schema;
    const key = and(eq(sessionRecordTags.sessionId, sessionId), eq(sessionRecordTags.tag, tag));
    return db.select().from(sessionRecordTags).where(key).get() !== undefined;
  };
  const crewTagged = (subscriptionId: string, tag: string): boolean => {
    const { subscriptionRecordTags } = schema;
    const key = and(eq(subscriptionRecordTags.subscriptionId, subscriptionId), eq(subscriptionRecordTags.tag, tag));
    return db.select().from(subscriptionRecordTags).where(key).get() !== undefined;
  };
  const steerOf = (turnId: string, steerId: string) => {
    const { turnSteers } = schema;
    return db
      .select()
      .from(turnSteers)
      .where(and(eq(turnSteers.turnId, turnId), eq(turnSteers.steerId, steerId)))
      .get();
  };
  const paused = (table: SQLiteTable, kind: string): Compared =>
    inSubscription(table, {
      place: ({ state, details: { pause } }) =>
        state === "Active" || pause?.reason.kind !== kind ? undefined : { ...pause.reason, pausedAt: pause.pausedAt },
      later: [subscriptionWentOn],
    });
  const tables = [
    inSession(sessions, {
      extra: {
        boxMemoryMib: sql`coalesce((SELECT box_memory_mib FROM session_box_memory WHERE session_id = sessions.session_id), sessions.box_memory_mib)`,
        boxDiskMib: sql`coalesce((SELECT box_disk_mib FROM session_box_disk WHERE session_id = sessions.session_id), sessions.box_disk_mib)`,
        newestTurnId: sql`(SELECT turn_id FROM turns WHERE session_id = sessions.session_id ORDER BY created_at DESC, turns.rowid DESC LIMIT 1)`,
        liveName: sql`CASE WHEN sessions.state != 'Archived' THEN sessions.name END`,
      },
      place: ({ details, ...session }, was) => {
        const { name, endpoint, modelSource } = details;
        const live = name !== undefined && session.state !== "Archived" && holdsName(session.sessionId, name);
        const unmoved = details.newestTurnId === was.newestTurnId;
        const newestTurnId = unmoved ? was.newestTurnId : newestAtCopy(details.newestTurnId);
        return { ...session, name, endpoint, modelSource, newestTurnId, liveName: live ? name : undefined };
      },
      later: [
        { ...sessionWentOn, fields: ["updatedAt"] },
        {
          reason: "SessionWentOn",
          fields: ["state", "hostId", "boxId", "model", "modelSource", "harnessVersion", "name", "liveName"],
          holds: (session, was) => sessionWrote(session) && was.state !== "Archived",
        },
        {
          reason: "SessionWentOn",
          fields: ["lastLineSeq"],
          holds: (session, was) => sessionWrote(session) && session.lastLineSeq > was.lastLineSeq,
        },
      ],
      leftBehind: {
        boxMemoryMib: "replaced by the value in session_box_memory where that table has one",
        boxDiskMib: "replaced by the value in session_box_disk where that table has one",
      },
    }),
    inSession(schema.sessionBoxMemory, { place: (session) => session }),
    inSession(schema.sessionBoxDisk, { place: (session) => session }),
    inSession(schema.sessionBoxRetention, { place: ({ details }) => details }),
    inSession(schema.sessionIssues, { place: ({ details }) => details.issue }),
    inSession(schema.sessionOrigins, {
      place: ({ details: { origin } }) => origin && { originSessionId: origin.sessionId, originTurnId: origin.turnId },
    }),
    inSession(schema.sessionTriggerOrigins, {
      place: ({ details: { trigger } }) => (trigger !== undefined && fired(trigger) ? trigger : undefined),
    }),
    inSession(schema.sessionSpineItems, { place: ({ details }) => details }),
    inSession(schema.sessionFailures, { place: ({ details }) => details.failure }),
    inSession(schema.sessionPrebuildOptOuts, { place: ({ details }) => (details.prebuildOptOut ? {} : undefined) }),
    inSession(schema.sessionConnectors, {
      place: ({ details }, { connectorId }) =>
        details.connectorIds.includes(connectorId) ? { connectorId } : undefined,
    }),
    inSession(schema.recallWakes, {
      place: ({ details }, was) =>
        details.recallWakes.find(({ connectorId, seq }) => connectorId === was.connectorId && seq === was.seq),
    }),
    inSession(schema.stopFailures, {
      place: ({ details }, was) =>
        details.stopFailures.find(({ stopFailureId }) => stopFailureId === was.stopFailureId),
    }),
    inSession(schema.suspendedDisks, {
      place: ({ details, retainedDiskBytes }) =>
        details.suspendedBox && { ...details.suspendedBox, diskBytes: retainedDiskBytes },
      later: [sessionWentOn],
    }),
    inSession(schema.boxSuspends, {
      place: ({ details: { suspendingBoxId } }) =>
        suspendingBoxId === undefined ? undefined : { boxId: suspendingBoxId },
      later: [sessionWentOn],
    }),
    inSession(schema.personStops, {
      place: ({ details }) => (details.stoppedByPerson ? {} : undefined),
      later: [sessionWentOn],
    }),
    inSession(schema.sessionPrebuildAbsences, {
      place: ({ details }) => details.prebuildAbsence,
      later: [sessionWentOn],
    }),
    inSession(schema.sessionPrebuildBoots, { place: ({ details }) => details.prebuildBoot, later: [sessionWentOn] }),
    inSession(schema.sessionPrebuildCheckouts, {
      place: ({ details }) => ({ inputDigest: details.checkoutDigest }),
      later: [sessionWentOn],
    }),
    inSession(schema.sessionTags, {
      place: ({ sessionId, details }, { tag }) =>
        details.tags.includes(tag) && ownTags(sessionId, tag) ? { tag } : undefined,
      later: [sessionWentOn],
    }),
    inSession(schema.sessionLifecycleDues, {
      place: ({ details }) => details.due,
      later: [
        sessionWentOn,
        {
          reason: "TimerRestarted",
          holds: ({ details: { due } }, was) => due !== undefined && due.dueAt > Math.max(was.dueAt, copiedAt),
        },
      ],
    }),
    inSession(schema.rateLimitWakes, {
      place: ({ details }, was) => details.rateLimitWakes.find(({ wakeAt }) => wakeAt === was.wakeAt),
      later: [
        sessionWentOn,
        { reason: "WakeTimePassed", fields: [ROW, "attempts"], holds: (_session, { wakeAt }) => dueHasPassed(wakeAt) },
      ],
    }),
    inSession(schema.rateLimitWakeRetries, {
      place: ({ details }, was) => details.rateLimitWakes.find(({ wakeAt }) => wakeAt === was.wakeAt),
      later: [
        sessionWentOn,
        { reason: "WakeTimePassed", fields: [ROW, "dueAt"], holds: (_session, { dueAt }) => dueHasPassed(dueAt) },
      ],
    }),
    inSession(schema.turnResends, {
      place: ({ details }) => details.resend,
      later: [
        sessionWentOn,
        {
          reason: "ResendTimePassed",
          fields: [ROW, "resendAt", "attempts"],
          holds: (_session, { resendAt }) => dueHasPassed(resendAt),
        },
      ],
    }),
    inSession(schema.snapshots, {
      place: ({ details }, was) => details.snapshots.find(({ snapshotId }) => snapshotId === was.snapshotId),
      later: [
        archivedSince,
        {
          reason: "SnapshotReplaced",
          fields: [ROW],
          holds: ({ details }, was) => details.snapshots.some(({ snapshotSeq }) => snapshotSeq > was.snapshotSeq),
        },
      ],
    }),
    inSession(schema.snapshotFailures, {
      place: ({ details }, was) => details.snapshotFailures.find(({ snapshotId }) => snapshotId === was.snapshotId),
      later: [archivedSince],
    }),
    inSession(schema.pendingDiscards, {
      place: ({ sessionId }, { hostId, boxId }) => {
        const { boxDiscards } = schema;
        const key = and(
          eq(boxDiscards.sessionId, sessionId),
          eq(boxDiscards.hostId, hostId),
          eq(boxDiscards.boxId, boxId),
        );
        return db.select().from(boxDiscards).where(key).get();
      },
      later: [
        sessionWentOn,
        {
          reason: "BoxGone",
          holds: ({ sessionId }, { hostId }) => {
            const { hostHeldBoxes } = schema;
            const key = and(eq(hostHeldBoxes.hostId, hostId), eq(hostHeldBoxes.holderId, sessionId));
            return db.select().from(hostHeldBoxes).where(key).get() === undefined;
          },
        },
      ],
    }),
    inTurn(turns, {
      extra: {
        model: sql`coalesce((SELECT model FROM turn_models WHERE turn_id = turns.turn_id), (SELECT model FROM sessions WHERE session_id = turns.session_id))`,
        modelSource: sql`coalesce((SELECT model_source FROM turn_models WHERE turn_id = turns.turn_id), (SELECT model_source FROM sessions WHERE session_id = turns.session_id))`,
        previousTurnId: sql`(SELECT p.turn_id FROM turns p WHERE p.session_id = turns.session_id AND (p.created_at, p.rowid) < (turns.created_at, turns.rowid) ORDER BY p.created_at DESC, p.rowid DESC LIMIT 1)`,
      },
      place: ({ details, ...turn }, was) => {
        const { model, modelSource, previousTurnId, failure, result } = details;
        const printed = was.resultPrinted === 1 ? "Success" : undefined;
        const kept =
          was.state !== "Running" || result === (was.stoppedAtToolCall === 1 ? "StoppedAtToolCall" : printed);
        const { resultPrinted, stoppedAtToolCall } = kept ? was : {};
        const reached = turn.state === "Failed" ? failure?.offered === true : turn.phase !== "Waiting";
        const offerSent = was.state === "Completed" ? was.offerSent : reached;
        return { ...turn, model, modelSource, previousTurnId, offerSent, resultPrinted, stoppedAtToolCall };
      },
      later: [
        {
          reason: "TurnWentOn",
          fields: [
            "state",
            "hostId",
            "boxId",
            "prompt",
            "updatedAt",
            "offerSent",
            "unheldHeartbeats",
            "resultPrinted",
            "stoppedAtToolCall",
            "model",
            "modelSource",
          ],
          holds: (turn, was) => turnWrote(turn) && (was.state === "Offered" || was.state === "Running"),
        },
        {
          reason: "TurnWentOn",
          fields: ["lineCount"],
          holds: (turn, was) => turnWrote(turn) && turn.lineCount > was.lineCount,
        },
      ],
      leftBehind: {
        resultPrinted: "only read while the turn runs, so an ended turn does not keep it",
        stoppedAtToolCall: "only read while the turn runs, so an ended turn does not keep it",
        offerSent: "a completed turn always reached its host, so it does not keep it",
      },
    }),
    inTurn(schema.turnFailures, {
      place: ({ sessionId, details }) => details.failure && { ...details.failure, sessionId },
    }),
    inTurn(schema.turnFolds, {
      place: ({ turnId, details: { foldedInto } }) =>
        foldedInto !== undefined && turnsOf([foldedInto])[0]?.details.foldedTurnIds.includes(turnId)
          ? { headTurnId: foldedInto }
          : undefined,
    }),
    inTurn(schema.turnCallers, { place: ({ details }) => details }),
    inTurn(schema.turnGoals, {
      place: ({ details: { goal } }, { createdAt }) => ({ goal, createdAt }),
      leftBehind: UNREAD,
    }),
    inTurn(schema.turnWarnings, {
      place: ({ details: { warning } }, { createdAt }) => ({ warning, createdAt }),
      later: [turnWentOn],
      leftBehind: UNREAD,
    }),
    inTurn(schema.turnModels, { place: ({ details }) => details, later: [turnWentOn] }),
    inTurn(schema.turnFullImages, {
      place: ({ details: { image } }, { createdAt }) => (image?.kind === "Full" ? { ...image, createdAt } : undefined),
      later: [turnWentOn],
      leftBehind: UNREAD,
    }),
    inTurn(schema.turnLayeredImages, {
      place: ({ details: { image } }, { createdAt }) =>
        image?.kind === "Layered" ? { ...image, createdAt } : undefined,
      later: [turnWentOn],
      leftBehind: UNREAD,
    }),
    inTurn(schema.sessionPrebuildOffers, {
      place: ({ sessionId, details: { offeredBoot } }, { choice }) => {
        if (offeredBoot?.kind !== "Layer") return { sessionId, choice: offeredBoot };
        const { storageKey, base } = StoredLayerSchema.parse(JSON.parse(choice)).layer ?? {};
        return { sessionId, choice: { ...offeredBoot, layer: { ...offeredBoot.layer, storageKey, base } } };
      },
      later: [turnWentOn],
      leftBehind: { choice: "the storage key and base of an offered layer were never read back from here" },
    }),
    inTurn(schema.turnCancels, {
      place: ({ details }) => (details.cancelRequested ? {} : undefined),
      later: [
        turnWentOn,
        turnSessionWentOn,
        {
          reason: "ArchivedBeforeCopy",
          holds: ({ sessionId }) => oldSession(sessionId)?.state === "Archived",
        },
      ],
      leftBehind: { [ROW]: "a cancel in a session that was already archived has nothing left to stop" },
    }),
    inTurn(schema.turnTriggerOrigins, {
      place: ({ details: { trigger } }) => (trigger !== undefined && fired(trigger) ? trigger : undefined),
    }),
    inTurn(schema.credentialHandovers, {
      place: ({ details }, was) =>
        details.handovers.find(({ credentialHandoverId }) => credentialHandoverId === was.credentialHandoverId),
    }),
    inTurn(schema.credentialHandoverHolders, {
      extra: {
        turnId: sql`(SELECT turn_id FROM credential_handovers WHERE credential_handover_id = credential_handover_holders.credential_handover_id)`,
      },
      place: ({ details }, { credentialHandoverId }) => {
        const handover = details.handovers.find((each) => each.credentialHandoverId === credentialHandoverId);
        return handover?.holder && { ...handover.holder, credentialHandoverId };
      },
    }),
    inTurn(schema.snapshotRequests, {
      place: ({ sessionId, details }, was) => {
        const request = details.snapshotRequests.find(({ snapshotId }) => snapshotId === was.snapshotId);
        return request && { ...request, sessionId };
      },
      later: [turnWentOn, turnSessionWentOn],
    }),
    inTurn(schema.subscriptionTurns, {
      place: ({ details }) => details.subscription,
      later: [
        turnWentOn,
        {
          reason: "SubscriptionGone",
          fields: [ROW],
          holds: (_turn, { subscriptionId }) => records.subscription(subscriptionId) === null,
        },
      ],
    }),
    inTurn(schema.subscriptionIdleWakeTurns, {
      place: ({ details }) => ({ subscriptionId: details.idleWakeSubscriptionId }),
    }),
    inTurn(schema.steers, {
      place: ({ turnId }, { steerId }) => steerOf(turnId, steerId),
      later: [{ reason: "SteerDelivered", fields: ["delivered"], holds: (_turn, { delivered }) => delivered === 0 }],
    }),
    inSubscription(subscriptions, {
      place: ({ details, ...subscription }) => ({ ...subscription, ...details }),
      later: [
        {
          ...subscriptionWentOn,
          fields: ["cursorEventId", "updatedAt", "crewFailuresInARow", "deliveryFailuresInARow", "startRefusalsInARow"],
        },
      ],
    }),
    inSubscription(schema.subscriptionEvents, {
      place: ({ details }, { event }) => (details.events.includes(event) ? { event } : undefined),
    }),
    inSubscription(schema.subscriptionCrewTags, {
      place: ({ subscriptionId, details }, { tag }) =>
        details.crewTags.includes(tag) && crewTagged(subscriptionId, tag) ? { tag } : undefined,
    }),
    inSubscription(schema.subscriptionEnds, {
      place: ({ state, details }) => (state === "Ended" ? details.end : undefined),
    }),
    inSubscription(schema.subscriptionActives, {
      place: ({ state }) => (state === "Active" ? {} : undefined),
      later: [subscriptionWentOn],
    }),
    paused(schema.subscriptionRequestedPauses, "ByRequest"),
    paused(schema.subscriptionDeliveryFailedPauses, "DeliveryFailed"),
    paused(schema.subscriptionCreditExhaustedPauses, "CreditExhausted"),
    paused(schema.subscriptionCrewFailingPauses, "CrewFailing"),
    paused(schema.subscriptionStartsRefusedPauses, "StartsRefused"),
    inSubscription(schema.subscriptionIdleSignals, {
      place: ({ details }) => ({ signalEventId: details.idleSignalEventId }),
      later: [subscriptionWentOn],
    }),
    inSubscription(schema.subscriptionRoomSignals, {
      place: ({ details }) => ({ signalEventId: details.roomSignalEventId }),
      later: [subscriptionWentOn],
    }),
    inSubscription(schema.subscriptionSessionFailures, {
      place: ({ details }) => details.sessionFailure,
      later: [subscriptionWentOn],
    }),
    inSubscription(schema.subscriptionRoomWaits, {
      place: ({ details }) => details.roomWait,
      later: [subscriptionWentOn],
    }),
    inSubscription(schema.subscriptionRoomWaitHosts, {
      place: ({ details }, { hostId }) => (details.roomWait?.hostIds.includes(hostId) ? { hostId } : undefined),
      later: [subscriptionWentOn],
    }),
    inSubscription(schema.subscriptionRoomWaitSizes, {
      place: ({ details }, was) =>
        details.roomWait?.sizes.find(
          ({ architecture, boxMemoryMib, boxDiskMib }) =>
            architecture === was.architecture && boxMemoryMib === was.boxMemoryMib && boxDiskMib === was.boxDiskMib,
        ),
      later: [subscriptionWentOn],
    }),
    inPrebuild(configurationPrebuilds, {
      place: (build) => build,
      later: [{ ...buildWentOn, fields: ["state", "updatedAt"] }],
    }),
    inPrebuild(schema.configurationPrebuildLayers, { place: ({ details }) => details.layer, later: [buildWentOn] }),
    inPrebuild(schema.configurationPrebuildFailures, { place: ({ details }) => details.failure, later: [buildWentOn] }),
    inEvent(events, { place: (event) => event }),
    inEvent(schema.eventSessions, { place: (event) => event }),
    inWake(triggers, {
      where: WAKES,
      place: ({ trigger, schedule }, was) => {
        const wake = trigger ?? schedule;
        const model = wake?.details.model;
        return {
          ...wake,
          ...wake?.details,
          source: trigger?.source ?? "Schedule",
          model: model ?? (was.modelNamed === 0 ? was.model : undefined),
          modelNamed: model !== undefined,
        };
      },
      later: [{ ...scheduleWentOn, fields: ["updatedAt"] }],
      leftBehind: { model: "a placeholder when the wake names no model" },
    }),
    inWake(triggerSessionTargets, {
      place: ({ trigger, schedule }) => trigger ?? (schedule?.details.wakes === "Session" ? schedule : undefined),
    }),
    inWake(triggerHandovers, {
      place: ({ schedule }) => (schedule?.details.wakes === "Handover" ? schedule : undefined),
    }),
    inWake(schema.triggerArmers, {
      place: ({ trigger, schedule }) => ({ sessionId: (trigger ?? schedule)?.details.armedBySessionId }),
    }),
    inWake(schema.triggerStartRepositories, {
      where: WAKES,
      place: ({ trigger, schedule }) => (trigger ?? schedule)?.details,
    }),
    inWake(schema.triggerGithubEvents, {
      where: WAKES,
      place: ({ trigger }) => (trigger?.source === "GitHub" ? trigger : undefined),
    }),
    inWake(schema.triggerConnectorEvents, {
      where: WAKES,
      place: ({ trigger }) =>
        trigger?.source === "Connector"
          ? { event: trigger.event, connectorId: trigger.details.connectorId }
          : undefined,
    }),
    inWake(schema.triggerConditions, {
      where: WAKES,
      place: ({ trigger }, was) =>
        trigger?.details.conditions.find(({ position, value }) => position === was.position && value === was.value),
    }),
    inWake(triggerAtSchedules, {
      where: WAKES,
      place: ({ schedule }) => (schedule?.details.when.kind === "At" ? schedule.details.when : undefined),
    }),
    inWake(schema.triggerCronSchedules, {
      where: WAKES,
      place: ({ schedule }) => (schedule?.details.when.kind === "Cron" ? schedule.details.when : undefined),
    }),
    inWake(schema.triggerScheduleDues, {
      where: WAKES,
      place: ({ schedule }) => (schedule?.state === "Armed" ? schedule : undefined),
      later: [
        scheduleWentOn,
        {
          reason: "ScheduleWentOn",
          holds: ({ schedule }, { dueAt }) => schedule !== null && dueHasPassed(dueAt) && schedule.dueAt > dueAt,
        },
      ],
    }),
    inWake(schema.triggerSchedulePauses, {
      where: WAKES,
      place: ({ schedule }) => schedule?.details,
      later: [scheduleWentOn],
    }),
    inWake(schema.triggerScheduleLastRuns, {
      where: WAKES,
      place: ({ schedule }) => schedule?.details.lastRun,
      later: [scheduleWentOn],
    }),
    inWake(schema.triggerScheduleFailures, {
      where: WAKES,
      place: ({ schedule }) => schedule?.details.failure,
      later: [scheduleWentOn],
    }),
    addedTo(schema.sessionRecords, schema.sessionRecords.sessionId, {
      writtenAt: schema.sessionRecords.updatedAt,
      old: sessions,
      oldKey: sessions.sessionId,
    }),
    addedTo(schema.turnRecords, schema.turnRecords.turnId, {
      writtenAt: schema.turnRecords.updatedAt,
      old: turns,
      oldKey: turns.turnId,
    }),
    addedTo(schema.turnSteers, schema.turnSteers.steerId, {
      writtenAt: schema.turnSteers.createdAt,
      old: schema.steers,
      oldKey: schema.steers.steerId,
    }),
    addedTo(schema.subscriptionRecords, schema.subscriptionRecords.subscriptionId, {
      writtenAt: schema.subscriptionRecords.updatedAt,
      old: subscriptions,
      oldKey: subscriptions.subscriptionId,
    }),
    addedTo(prebuildRecords, prebuildRecords.prebuildId, {
      writtenAt: prebuildRecords.updatedAt,
      old: configurationPrebuilds,
      oldKey: configurationPrebuilds.prebuildId,
    }),
    addedTo(schema.wakeTriggers, schema.wakeTriggers.triggerId, {
      writtenAt: schema.wakeTriggers.updatedAt,
      old: triggers,
      oldKey: triggers.triggerId,
    }),
    addedTo(schema.wakeSchedules, schema.wakeSchedules.triggerId, {
      writtenAt: schema.wakeSchedules.updatedAt,
      old: triggers,
      oldKey: triggers.triggerId,
    }),
  ];
  return { copiedAt, tables };
};

export const tableCopyList = (source: TableCopySource): TableCopyList => {
  const { copiedAt, tables } = comparedTables(source);
  return {
    copiedAt,
    tables: tables.map(({ table, side, leftBehind }) => ({ table: getTableName(table), side, leftBehind })),
  };
};

export const tableCopyPage = async (
  source: TableCopySource,
  table: string,
  after: string,
): Promise<TableCopyPage | null> => {
  const compared = comparedTables(source).tables.find((each) => getTableName(each.table) === table);
  return compared === undefined ? null : { table, ...(await compared.page(after)) };
};
