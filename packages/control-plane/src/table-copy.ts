import { and, asc, desc, eq, getTableColumns, getTableName, gt, gte, lte, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import type { DurableDb } from "./db/client.ts";
import * as schema from "./db/tenant-schema.ts";
import { inJsonList, rowId } from "./db/values.ts";
import {
  EVENT_RETENTION_MS,
  inFlight,
  PrebuildDetailsSchema,
  type SessionRecord,
  StoredEventSchema,
  type SubscriptionRecord,
  type TriggerFiring,
  type TurnRecord,
  toSessionRecord,
  toSubscriptionRecord,
  toTurnRecord,
} from "./tenant-records.ts";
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
  gone?: (id: string) => string | undefined;
};
type Copy<Now, Was> = {
  place: (now: Now, was: Was) => object | undefined;
  later?: Rule<Now, Was>[];
  extra?: Record<string, SQL>;
  where?: SQL;
  leftBehind?: Record<string, string>;
};
type Finding = { row: string; id: string; fields: string[]; missingSession?: string };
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
  page: (after: string) => Page;
};

export type TableCopyList = {
  copiedAt: number;
  tables: { table: string; side: Compared["side"]; leftBehind: Record<string, string> }[];
};
export type TableCopyPage = Page & { table: string };

type TenantDb = DurableDb<typeof schema>;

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

const WAS_OPEN = sql`(turns.state IN ('Offered', 'Running')
  OR EXISTS (SELECT 1 FROM snapshot_requests WHERE turn_id = turns.turn_id)
  OR (EXISTS (SELECT 1 FROM turn_cancels WHERE turn_id = turns.turn_id)
    AND (SELECT state FROM sessions WHERE session_id = turns.session_id) != 'Archived'))`;

const fills = (template: string, prompt: string): boolean => {
  const literals = template.split(/\{\{[^{}]*\}\}/).map((literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return (
    literals.some((literal) => literal.trim() !== "") && new RegExp(`^${literals.join("[\\s\\S]*")}$`).test(prompt)
  );
};

const comparedTables = (db: TenantDb): { copiedAt: number; tables: Compared[] } => {
  const { appliedAt: copiedAt } = db.get<{ appliedAt: number }>(
    sql`SELECT applied_at AS "appliedAt" FROM __migrations WHERE name = ${COPY_MIGRATION}`,
  );
  const { lastEventId } = db.get<{ lastEventId: number }>(
    sql`SELECT coalesce(max(event_id), 0) AS "lastEventId" FROM events`,
  );
  const since = (at: number | string | undefined): boolean => at !== undefined && new Date(at).getTime() > copiedAt;
  const { sessionRecords, sessions, subscriptionRecords, subscriptions, turnRecords, turns } = schema;
  const sessionsOf = (ids: string[]): SessionRecord[] =>
    db.select().from(sessionRecords).where(inJsonList(sessionRecords.sessionId, ids)).all().map(toSessionRecord);
  const turnsOf = (ids: string[]): TurnRecord[] =>
    db.select().from(turnRecords).where(inJsonList(turnRecords.turnId, ids)).all().map(toTurnRecord);
  const subscriptionsOf = (ids: string[]): SubscriptionRecord[] =>
    db
      .select()
      .from(subscriptionRecords)
      .where(inJsonList(subscriptionRecords.subscriptionId, ids))
      .all()
      .map(toSubscriptionRecord);
  const sessionOf = (sessionId: string): SessionRecord | undefined => sessionsOf([sessionId])[0];
  const turnOf = (turnId: string | undefined): TurnRecord | undefined =>
    turnId === undefined ? undefined : turnsOf([turnId])[0];
  const oldSession = (sessionId: string) =>
    db.select().from(schema.sessions).where(eq(schema.sessions.sessionId, sessionId)).get();

  const into =
    <Now>(owner: Owner<Now>) =>
    <Old extends SQLiteTable>(table: Old, copy: Copy<Now, Old["$inferSelect"] & Row>): Compared => {
      const { place, later = [], extra = {}, where, leftBehind = {} } = copy;
      const page = (after: string): Page => {
        const rows = db
          .select({ ...getTableColumns(table), ...extra, row: rowId(table) })
          .from(table)
          .where(and(gt(rowId(table), Number(after)), where))
          .orderBy(asc(rowId(table)))
          .limit(PAGE_ROWS)
          .all() as (Old["$inferSelect"] & Row & { row: number })[];
        const owners = new Map(owner.load([...new Set(rows.map((was) => String(was[owner.key])))]));
        const result: Page = { rows: rows.length, next: nextOf(rows), later: [], different: [] };
        for (const was of rows) {
          const id = String(was[owner.key]);
          const finding = { row: String(was.row), id, fields: [ROW] };
          const held = owners.get(id);
          if (held === undefined) {
            const sessionId = owner.sessionOf?.(id) ?? undefined;
            const lost = sessionId !== undefined && sessionOf(sessionId) === undefined;
            if (owner.sessionOf !== undefined && (sessionId === undefined || oldSession(sessionId) === undefined))
              result.later.push({ ...finding, reasons: ["OwnerGoneBeforeCopy"] });
            else if (lost) result.different.push({ ...finding, missingSession: sessionId });
            else {
              const reason = owner.gone?.(id);
              if (reason === undefined) result.different.push(finding);
              else result.later.push({ ...finding, reasons: [reason] });
            }
            continue;
          }
          const fields = differing(was, place(held, was), ["row", owner.key]);
          if (fields.length === 0) continue;
          const covers = (rule: Rule<Now, Old["$inferSelect"] & Row>, field: string): boolean =>
            rule.fields?.includes(field) ?? true;
          const rules = later.filter((rule) => fields.some((field) => covers(rule, field)) && rule.holds(held, was));
          const unexplained = fields.filter((field) => !rules.some((rule) => covers(rule, field)));
          if (unexplained.length > 0) result.different.push({ ...finding, fields: unexplained });
          else {
            const reasons = [...new Set(rules.map(({ reason }) => reason))];
            result.later.push({ ...finding, fields, reasons });
          }
        }
        return result;
      };
      return { table, side: "Old", leftBehind, page };
    };

  const addedTo = (
    table: SQLiteTable,
    key: SQLiteColumn,
    {
      writtenAt,
      old,
      oldKey,
      follows = () => true,
    }: { writtenAt: SQLiteColumn; old: SQLiteTable; oldKey: SQLiteColumn; follows?: (row: string) => boolean },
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
      const known = db
        .select({ id: sql<string>`${oldKey}` })
        .from(old)
        .where(inJsonList(oldKey, ids))
        .all();
      const heldBefore = new Set(known.map(({ id }) => id));
      const result: Page = { rows: rows.length, next: nextOf(rows), later: [], different: [] };
      for (const { row, writtenAt } of rows.filter(({ row }) => !heldBefore.has(row))) {
        const finding = { row, id: row, fields: [ROW] };
        if (since(writtenAt) && follows(row)) result.later.push({ ...finding, reasons: ["WrittenAfterCopy"] });
        else result.different.push(finding);
      }
      return result;
    },
  });

  const inSession = into<SessionRecord>({
    key: "sessionId",
    load: (ids) => sessionsOf(ids).map((session) => [session.sessionId, session]),
    sessionOf: (id) => id,
  });
  const inTurn = into<TurnRecord>({
    key: "turnId",
    load: (ids) => turnsOf(ids).map((turn) => [turn.turnId, turn]),
    sessionOf: (id) => db.select().from(turns).where(eq(turns.turnId, id)).get()?.sessionId,
  });
  const inSubscription = into<SubscriptionRecord>({
    key: "subscriptionId",
    load: (ids) => subscriptionsOf(ids).map((subscription) => [subscription.subscriptionId, subscription]),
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
  type Wake = { trigger: ReturnType<typeof wakeTrigger>; schedule: ReturnType<typeof wakeSchedule> };
  const wakeOf = (id: string): Wake => ({ trigger: wakeTrigger(db, id), schedule: wakeSchedule(db, id) });
  const isGone = ({ trigger, schedule }: Wake): boolean => trigger === null && schedule === null;
  const oldWake = (id: string) =>
    db
      .select({
        prompt: triggers.prompt,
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
  const promptsSince = (session: SessionRecord): string[] =>
    db
      .all<{ prompt: string }>(sql`
        WITH RECURSIVE sent AS (
          SELECT prompt, details FROM turn_records
          WHERE turn_id = ${session.details.newestTurnId ?? null} AND created_at > ${copiedAt}
          UNION ALL
          SELECT earlier.prompt, earlier.details FROM sent
          JOIN turn_records AS earlier ON earlier.turn_id = json_extract(sent.details, '$.previousTurnId')
          WHERE earlier.created_at > ${copiedAt}
        )
        SELECT prompt FROM sent`)
      .map(({ prompt }) => prompt);
  const goneWith = (sessionId: string, prompt: string): number =>
    db
      .select({ triggerId: triggers.triggerId })
      .from(triggers)
      .innerJoin(triggerSessionTargets, eq(triggerSessionTargets.triggerId, triggers.triggerId))
      .where(and(eq(triggerSessionTargets.sessionId, sessionId), eq(triggers.prompt, prompt)))
      .all()
      .filter(({ triggerId }) => isGone(wakeOf(triggerId))).length;
  const inWake = into<Wake>({
    key: "triggerId",
    load: (ids) =>
      ids.flatMap((id) => {
        const wake = wakeOf(id);
        return isGone(wake) ? [] : [[id, wake] satisfies [string, Wake]];
      }),
    sessionOf: (id) => {
      const wake = oldWake(id);
      return wake?.target ?? wake?.handover;
    },
    gone: (id) => {
      const wake = oldWake(id);
      if (wake === undefined) return undefined;
      if (wake.target === null)
        return wake.at !== null && fired({ triggerId: id, deliveryId: wake.at }) ? "WakeFired" : undefined;
      const session = sessionOf(wake.target);
      if (session === undefined) return undefined;
      if (archivedSince.holds(session)) return "SessionArchived";
      const sent = promptsSince(session).filter((prompt) => fills(wake.prompt, prompt));
      return sent.length >= goneWith(wake.target, wake.prompt) ? "WakeFired" : undefined;
    },
  });

  const { hostHeldBoxes, hostReports } = schema;
  const hostHeard = (hostId: string): boolean =>
    since(db.select().from(hostReports).where(eq(hostReports.hostId, hostId)).get()?.heardAt);
  const boxGone = (hostId: string, sessionId: string): boolean => {
    const held = and(eq(hostHeldBoxes.hostId, hostId), eq(hostHeldBoxes.holderId, sessionId));
    return hostHeard(hostId) && db.select().from(hostHeldBoxes).where(held).get() === undefined;
  };
  const oldTurn = (turnId: string) => db.select().from(turns).where(eq(turns.turnId, turnId)).get();
  const placedSince = ({ hostId, details }: TurnRecord): boolean =>
    details.handovers.some((handover) => handover.hostId === hostId && since(handover.createdAt));
  const lastRuns = ({ details }: SessionRecord): TurnRecord[] => {
    const newest = turnOf(details.newestTurnId);
    return [newest, turnOf(newest?.details.previousHandoverTurnId)].filter((turn) => turn !== undefined);
  };
  const placedTurn = (session: SessionRecord): TurnRecord | undefined =>
    lastRuns(session).find(
      (turn) => placedSince(turn) && turn.hostId === session.hostId && turn.boxId === session.boxId,
    );
  const sentSince = ({ details }: SessionRecord): boolean => since(turnOf(details.newestTurnId)?.createdAt);
  const isReplaced = ({ details }: SessionRecord, snapshotSeq: number): boolean =>
    details.snapshots.some((newer) => newer.snapshotSeq > snapshotSeq && since(newer.createdAt));
  const ranOn = ({ turnId, updatedAt }: TurnRecord): boolean => {
    const was = oldTurn(turnId);
    return was !== undefined && inFlight(was) && since(updatedAt);
  };

  const stateChanged = { reason: "SessionStateChanged", holds: (session: SessionRecord) => since(session.enteredAt) };
  const boxPlaced = { reason: "BoxPlaced", holds: (session: SessionRecord) => placedTurn(session) !== undefined };
  const turnSent = { reason: "TurnSent", holds: sentSince };
  const archivedSince = {
    reason: "SessionArchived",
    fields: [ROW],
    holds: (session: SessionRecord) => session.state === "Archived" && since(session.enteredAt),
  };
  const turnPlaced = { reason: "TurnPlaced", holds: placedSince };
  const turnRanOn = { reason: "TurnRanOn", holds: ranOn };
  const pausedSince = {
    reason: "SubscriptionStateChanged",
    holds: ({ state, updatedAt, details: { pause, end } }: SubscriptionRecord) =>
      since(end?.endedAt) || since(pause?.pausedAt) || (state === "Active" && since(updatedAt)),
  };
  const signalRead = {
    reason: "SignalRead",
    holds: ({ cursorEventId, updatedAt }: SubscriptionRecord, was: { signalEventId: number }) =>
      since(updatedAt) && cursorEventId >= was.signalEventId,
  };
  const roomSignalled = {
    reason: "RoomSignalled",
    holds: ({ details: { roomSignalEventId } }: SubscriptionRecord) => (roomSignalEventId ?? 0) > lastEventId,
  };
  const scheduleChanged = {
    reason: "ScheduleChanged",
    holds: ({ schedule }: Wake) => since(schedule?.updatedAt),
  };
  const scheduleRan = {
    reason: "ScheduleRan",
    holds: ({ schedule }: Wake) => since(schedule?.details.lastRun?.firedAt),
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
      later: [pausedSince],
    });
  const tables = [
    inSession(sessions, {
      extra: {
        boxMemoryMib: sql`coalesce((SELECT box_memory_mib FROM session_box_memory WHERE session_id = sessions.session_id), sessions.box_memory_mib)`,
        boxDiskMib: sql`coalesce((SELECT box_disk_mib FROM session_box_disk WHERE session_id = sessions.session_id), sessions.box_disk_mib)`,
        newestTurnId: sql`(SELECT turn_id FROM turns WHERE session_id = sessions.session_id ORDER BY created_at DESC, turns.rowid DESC LIMIT 1)`,
        liveName: sql`CASE WHEN sessions.state != 'Archived' THEN sessions.name END`,
        openTurnIds: sql`(SELECT json_group_array(turn_id ORDER BY created_at, turns.rowid) FROM turns WHERE session_id = sessions.session_id AND ${WAS_OPEN})`,
        isOpen: sql`(sessions.state != 'Archived' OR EXISTS (SELECT 1 FROM turns WHERE session_id = sessions.session_id AND ${WAS_OPEN}))`,
      },
      place: ({ details, ...session }) => {
        const { name, endpoint, modelSource, newestTurnId, openTurnIds } = details;
        const live = name !== undefined && session.state !== "Archived" && holdsName(session.sessionId, name);
        return {
          ...session,
          name,
          endpoint,
          modelSource,
          newestTurnId,
          openTurnIds,
          liveName: live ? name : undefined,
        };
      },
      later: [
        { reason: "SessionWentOn", fields: ["updatedAt"], holds: ({ updatedAt }) => since(updatedAt) },
        { ...stateChanged, fields: ["state"] },
        {
          reason: "SessionStateChanged",
          fields: ["liveName"],
          holds: ({ state, enteredAt }, was) =>
            since(enteredAt) && (state === "Archived") !== (was.state === "Archived"),
        },
        { ...boxPlaced, fields: ["hostId", "boxId", "harnessVersion"] },
        {
          reason: "BoxPlaced",
          fields: ["model", "modelSource"],
          holds: (session) => {
            const ran = placedTurn(session)?.details;
            return ran?.model === session.model && ran.modelSource === session.details.modelSource;
          },
        },
        {
          reason: "WokenFromArchive",
          fields: ["name"],
          holds: (session, was) => was.state === "Archived" && placedTurn(session) !== undefined,
        },
        {
          reason: "TurnRanOn",
          fields: ["lastLineSeq"],
          holds: (session, was) =>
            lastRuns(session).some(
              ({ updatedAt, lineCount }) =>
                since(updatedAt) && lineCount > 0 && session.lastLineSeq - was.lastLineSeq >= lineCount,
            ),
        },
        { ...turnSent, fields: ["newestTurnId"] },
        {
          reason: "TurnsOpenedOrClosed",
          fields: ["openTurnIds"],
          holds: ({ sessionId, details: { openTurnIds } }, was) => {
            const before = z.array(z.string()).parse(JSON.parse(String(was.openTurnIds)));
            return (
              before.every((turnId) => openTurnIds.includes(turnId) || turnOf(turnId)?.isOpen === 0) &&
              openTurnIds.every((turnId) => {
                const turn = turnOf(turnId);
                return turn?.sessionId === sessionId && (before.includes(turnId) || since(turn.createdAt));
              })
            );
          },
        },
        {
          reason: "TurnsOpenedOrClosed",
          fields: ["isOpen"],
          holds: ({ isOpen, enteredAt, state, lastTurnAt, details: { openTurnIds } }) =>
            (since(enteredAt) || since(lastTurnAt)) &&
            isOpen === Number(state !== "Archived" || openTurnIds.length > 0),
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
      later: [
        { ...stateChanged, fields: [ROW] },
        { reason: "DiskKeptAgain", holds: ({ details }) => since(details.suspendedBox?.retainedAt) },
      ],
    }),
    inSession(schema.boxSuspends, {
      place: ({ details: { suspendingBoxId } }) =>
        suspendingBoxId === undefined ? undefined : { boxId: suspendingBoxId },
      later: [stateChanged],
    }),
    inSession(schema.personStops, {
      place: ({ details }) => (details.stoppedByPerson ? {} : undefined),
      later: [turnSent],
    }),
    inSession(schema.sessionPrebuildAbsences, {
      place: ({ details }) => details.prebuildAbsence,
      later: [boxPlaced],
    }),
    inSession(schema.sessionPrebuildBoots, { place: ({ details }) => details.prebuildBoot, later: [boxPlaced] }),
    inSession(schema.sessionPrebuildCheckouts, {
      place: ({ details }) => ({ inputDigest: details.checkoutDigest }),
      later: [boxPlaced],
    }),
    inSession(schema.sessionTags, {
      place: ({ sessionId, details }, { tag }) =>
        details.tags.includes(tag) && ownTags(sessionId, tag) ? { tag } : undefined,
    }),
    inSession(schema.sessionLifecycleDues, {
      place: ({ details }) => details.due,
      later: [stateChanged, { reason: "TurnRanOn", holds: ({ lastTurnAt }) => since(lastTurnAt) }],
    }),
    inSession(schema.rateLimitWakes, {
      place: ({ details }, was) => details.rateLimitWakes.find(({ wakeAt }) => wakeAt === was.wakeAt),
      later: [
        { ...stateChanged, fields: [ROW] },
        { ...turnSent, fields: [ROW] },
        {
          reason: "WakeRetried",
          fields: ["attempts"],
          holds: ({ details }, was) =>
            details.rateLimitWakes.some(
              ({ wakeAt, attempts, dueAt }) => wakeAt === was.wakeAt && attempts > was.attempts && since(dueAt),
            ),
        },
      ],
    }),
    inSession(schema.rateLimitWakeRetries, {
      place: ({ details }, was) => details.rateLimitWakes.find(({ wakeAt }) => wakeAt === was.wakeAt),
      later: [
        { ...stateChanged, fields: [ROW] },
        { ...turnSent, fields: [ROW] },
        {
          reason: "WakeRetried",
          fields: ["dueAt"],
          holds: ({ details }, was) =>
            details.rateLimitWakes.some(
              ({ wakeAt, dueAt }) => wakeAt === was.wakeAt && dueAt !== undefined && dueAt > was.dueAt && since(dueAt),
            ),
        },
      ],
    }),
    inSession(schema.turnResends, {
      place: ({ details }) => details.resend,
      later: [
        { ...stateChanged, fields: [ROW] },
        { ...turnSent, fields: [ROW] },
        {
          reason: "ResendRetried",
          fields: ["resendAt", "attempts"],
          holds: ({ details: { resend } }, was) =>
            resend !== undefined && resend.attempts > was.attempts && since(resend.resendAt),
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
          holds: (session, { snapshotSeq }) => isReplaced(session, snapshotSeq),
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
      later: [{ reason: "BoxGone", holds: ({ sessionId }, { hostId }) => boxGone(hostId, sessionId) }],
    }),
    inTurn(turns, {
      extra: {
        model: sql`coalesce((SELECT model FROM turn_models WHERE turn_id = turns.turn_id), (SELECT model FROM sessions WHERE session_id = turns.session_id))`,
        modelSource: sql`coalesce((SELECT model_source FROM turn_models WHERE turn_id = turns.turn_id), (SELECT model_source FROM sessions WHERE session_id = turns.session_id))`,
        previousTurnId: sql`(SELECT p.turn_id FROM turns p WHERE p.session_id = turns.session_id AND (p.created_at, p.rowid) < (turns.created_at, turns.rowid) ORDER BY p.created_at DESC, p.rowid DESC LIMIT 1)`,
        previousHandoverTurnId: sql`(SELECT p.turn_id FROM turns p WHERE p.session_id = turns.session_id AND (p.created_at, p.rowid) < (turns.created_at, turns.rowid) AND (p.state IN ('Offered', 'Running') OR EXISTS (SELECT 1 FROM credential_handovers WHERE turn_id = p.turn_id)) ORDER BY p.created_at DESC, p.rowid DESC LIMIT 1)`,
        isOpen: WAS_OPEN,
      },
      place: ({ details, ...turn }, was) => {
        const { model, modelSource, previousTurnId, previousHandoverTurnId, failure, result } = details;
        const printed = was.resultPrinted === 1 ? "Success" : undefined;
        const kept =
          was.state !== "Running" || result === (was.stoppedAtToolCall === 1 ? "StoppedAtToolCall" : printed);
        const { resultPrinted, stoppedAtToolCall } = kept ? was : {};
        const reached = turn.state === "Failed" ? failure?.offered === true : turn.phase !== "Waiting";
        const offerSent = was.state === "Completed" ? was.offerSent : reached;
        const runs = { model, modelSource, previousTurnId, previousHandoverTurnId };
        return { ...turn, ...runs, offerSent, resultPrinted, stoppedAtToolCall };
      },
      later: [
        {
          reason: "TurnRanOn",
          fields: ["state", "updatedAt", "resultPrinted", "stoppedAtToolCall"],
          holds: (turn, was) => inFlight(was) && since(turn.updatedAt),
        },
        {
          reason: "TurnRanOn",
          fields: ["lineCount"],
          holds: (turn, was) => inFlight(was) && since(turn.updatedAt) && turn.lineCount > was.lineCount,
        },
        { ...turnPlaced, fields: ["hostId", "boxId", "model", "modelSource", "previousHandoverTurnId"] },
        {
          reason: "TurnPlaced",
          fields: ["prompt"],
          holds: (turn) => turn.details.subscription?.composed === true && placedSince(turn),
        },
        { reason: "TurnPhaseChanged", fields: ["offerSent"], holds: ({ phaseAt }) => since(phaseAt) },
        { reason: "HostReported", fields: ["unheldHeartbeats"], holds: ({ hostId }) => hostHeard(hostId) },
        {
          reason: "TurnClosed",
          fields: ["isOpen"],
          holds: ({ isOpen, phase, details: { snapshotRequests, cancelRequested } }) =>
            isOpen === 0 && phase === "Ended" && snapshotRequests.length === 0 && !cancelRequested,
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
      later: [turnRanOn],
      leftBehind: UNREAD,
    }),
    inTurn(schema.turnModels, { place: ({ details }) => details, later: [turnPlaced] }),
    inTurn(schema.turnFullImages, {
      place: ({ details: { image } }, { createdAt }) => (image?.kind === "Full" ? { ...image, createdAt } : undefined),
      later: [turnPlaced],
      leftBehind: UNREAD,
    }),
    inTurn(schema.turnLayeredImages, {
      place: ({ details: { image } }, { createdAt }) =>
        image?.kind === "Layered" ? { ...image, createdAt } : undefined,
      later: [turnPlaced],
      leftBehind: UNREAD,
    }),
    inTurn(schema.sessionPrebuildOffers, {
      place: ({ sessionId, details: { offeredBoot } }, { choice }) => {
        if (offeredBoot?.kind !== "Layer") return { sessionId, choice: offeredBoot };
        const { storageKey, base } = StoredLayerSchema.parse(JSON.parse(choice)).layer ?? {};
        return { sessionId, choice: { ...offeredBoot, layer: { ...offeredBoot.layer, storageKey, base } } };
      },
      later: [{ reason: "TurnPhaseChanged", holds: ({ phaseAt }) => since(phaseAt) }],
      leftBehind: { choice: "the storage key and base of an offered layer were never read back from here" },
    }),
    inTurn(schema.turnCancels, {
      place: ({ details }) => (details.cancelRequested ? {} : undefined),
      later: [
        {
          reason: "SessionStateChanged",
          holds: ({ sessionId }) => since(sessionOf(sessionId)?.enteredAt),
        },
        { reason: "BoxGone", holds: ({ hostId, sessionId }) => boxGone(hostId, sessionId) },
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
      later: [
        {
          reason: "SnapshotAnswered",
          fields: [ROW],
          holds: ({ sessionId }, was) => {
            const session = sessionOf(sessionId);
            if (session === undefined) return false;
            const { snapshots, snapshotFailures } = session.details;
            return (
              [...snapshots, ...snapshotFailures].some(({ snapshotId }) => snapshotId === was.snapshotId) ||
              isReplaced(session, was.snapshotSeq) ||
              archivedSince.holds(session)
            );
          },
        },
      ],
    }),
    inTurn(schema.subscriptionTurns, {
      place: ({ details }) => details.subscription,
      later: [
        { ...turnPlaced, fields: ["composed", "lastEventId"] },
        {
          reason: "DeliveryCancelled",
          fields: [ROW],
          holds: ({ updatedAt }, { subscriptionId }) => {
            const [subscription] = subscriptionsOf([subscriptionId]);
            return since(updatedAt) && subscription !== undefined && pausedSince.holds(subscription);
          },
        },
      ],
    }),
    inTurn(schema.subscriptionIdleWakeTurns, {
      place: ({ details }) => ({ subscriptionId: details.idleWakeSubscriptionId }),
    }),
    inTurn(schema.steers, {
      place: ({ turnId }, { steerId }) => steerOf(turnId, steerId),
      later: [
        {
          reason: "SteerDelivered",
          fields: ["delivered"],
          holds: ({ turnId }, { delivered }) => delivered === 0 && inFlight(oldTurn(turnId) ?? { state: "" }),
        },
      ],
    }),
    inSubscription(subscriptions, {
      place: ({ details, ...subscription }) => ({ ...subscription, ...details }),
      later: [
        {
          reason: "SubscriptionWentOn",
          fields: ["updatedAt", "crewFailuresInARow", "deliveryFailuresInARow", "startRefusalsInARow"],
          holds: ({ updatedAt }) => since(updatedAt),
        },
        {
          reason: "EventsDelivered",
          fields: ["cursorEventId"],
          holds: ({ updatedAt, cursorEventId }, was) => since(updatedAt) && cursorEventId > was.cursorEventId,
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
      later: [pausedSince],
    }),
    paused(schema.subscriptionRequestedPauses, "ByRequest"),
    paused(schema.subscriptionDeliveryFailedPauses, "DeliveryFailed"),
    paused(schema.subscriptionCreditExhaustedPauses, "CreditExhausted"),
    paused(schema.subscriptionCrewFailingPauses, "CrewFailing"),
    paused(schema.subscriptionStartsRefusedPauses, "StartsRefused"),
    inSubscription(schema.subscriptionIdleSignals, {
      place: ({ details }) => ({ signalEventId: details.idleSignalEventId }),
      later: [
        signalRead,
        { reason: "SignalledAgain", holds: ({ details }) => (details.idleSignalEventId ?? 0) > lastEventId },
      ],
    }),
    inSubscription(schema.subscriptionRoomSignals, {
      place: ({ details }) => ({ signalEventId: details.roomSignalEventId }),
      later: [signalRead, roomSignalled],
    }),
    inSubscription(schema.subscriptionSessionFailures, {
      place: ({ details }) => details.sessionFailure,
      later: [
        { reason: "SessionFailedAgain", holds: ({ details }) => since(details.sessionFailure?.updatedAt) },
        {
          reason: "TurnRanOn",
          fields: [ROW],
          holds: ({ sessionId }) => since(sessionOf(sessionId)?.lastTurnAt),
        },
        { ...pausedSince, fields: [ROW] },
      ],
    }),
    inSubscription(schema.subscriptionRoomWaits, {
      place: ({ details }) => details.roomWait,
      later: [roomSignalled],
    }),
    inSubscription(schema.subscriptionRoomWaitHosts, {
      place: ({ details }, { hostId }) => (details.roomWait?.hostIds.includes(hostId) ? { hostId } : undefined),
      later: [roomSignalled],
    }),
    inSubscription(schema.subscriptionRoomWaitSizes, {
      place: ({ details }, was) =>
        details.roomWait?.sizes.find(
          ({ architecture, boxMemoryMib, boxDiskMib }) =>
            architecture === was.architecture && boxMemoryMib === was.boxMemoryMib && boxDiskMib === was.boxDiskMib,
        ),
      later: [roomSignalled],
    }),
    inPrebuild(configurationPrebuilds, {
      place: (build) => build,
      later: [{ reason: "BuildWentOn", fields: ["state", "updatedAt"], holds: ({ updatedAt }) => since(updatedAt) }],
    }),
    inPrebuild(schema.configurationPrebuildLayers, { place: ({ details }) => details.layer }),
    inPrebuild(schema.configurationPrebuildFailures, { place: ({ details }) => details.failure }),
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
      later: [{ ...scheduleChanged, fields: ["updatedAt"] }],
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
      later: [scheduleRan, scheduleChanged],
    }),
    inWake(schema.triggerSchedulePauses, {
      where: WAKES,
      place: ({ schedule }) => schedule?.details,
      later: [scheduleChanged],
    }),
    inWake(schema.triggerScheduleLastRuns, {
      where: WAKES,
      place: ({ schedule }) => schedule?.details.lastRun,
      later: [scheduleRan],
    }),
    inWake(schema.triggerScheduleFailures, {
      where: WAKES,
      place: ({ schedule }) => schedule?.details.failure,
      later: [
        scheduleRan,
        scheduleChanged,
        { reason: "ScheduleFailedAgain", holds: ({ schedule }) => since(schedule?.details.failure?.updatedAt) },
      ],
    }),
    addedTo(schema.sessionRecords, schema.sessionRecords.sessionId, {
      writtenAt: schema.sessionRecords.updatedAt,
      old: sessions,
      oldKey: sessions.sessionId,
    }),
    addedTo(schema.turnRecords, schema.turnRecords.turnId, {
      writtenAt: schema.turnRecords.updatedAt,
      follows: (turnId) => {
        const turn = turnOf(turnId);
        const previousTurnId = turn?.details.previousTurnId;
        if (previousTurnId !== undefined && oldTurn(previousTurnId) === undefined) return true;
        const newestBefore = db
          .select()
          .from(turns)
          .where(eq(turns.sessionId, turn?.sessionId ?? ""))
          .orderBy(desc(turns.createdAt), desc(rowId(turns)))
          .limit(1)
          .get();
        return previousTurnId === newestBefore?.turnId;
      },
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

export const tableCopyList = (db: TenantDb): TableCopyList => {
  const { copiedAt, tables } = comparedTables(db);
  return {
    copiedAt,
    tables: tables.map(({ table, side, leftBehind }) => ({ table: getTableName(table), side, leftBehind })),
  };
};

export const tableCopyPage = (db: TenantDb, table: string, after: string): TableCopyPage | null => {
  const compared = comparedTables(db).tables.find((each) => getTableName(each.table) === table);
  return compared === undefined ? null : { table, ...compared.page(after) };
};
