import { SessionStatusSchema } from "@tumpel/schemas";
import { and, count, desc, eq, exists, inArray, lt, ne, notExists, type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import type { DurableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import type { TenantInput } from "./tenant-api.ts";
import { inFlight, SessionDetailsSchema, UNKNOWN_SESSION_STATES } from "./tenant-records.ts";
import type { Session, Turn } from "./tenant-sessions.ts";

type SessionStatus = z.infer<typeof SessionStatusSchema>;
type StatusFilter = Pick<TenantInput<"listSessionStatuses">, "tag" | "limit" | "after">;
type TenantDb = DurableDb<typeof tenantSchema>;

export type ListedStatus = { createdAt: number; status: SessionStatus };

const { lineTurns, prebuildRecords, queuedStarts, sessionRecords, sessionRecordTags, turnRecords } = tenantSchema;
const listed = SessionDetailsSchema.pick({ tags: true, openTurnIds: true }).shape;

const iso = (at: number): string => new Date(at).toISOString();

const positionOf = (after: string): SQL => {
  const at = after.indexOf(":");
  return sql`(${Number(after.slice(0, at))}, ${after.slice(at + 1)})`;
};

const selectOpen = (db: TenantDb, { tag = [], limit, after }: StatusFilter) => {
  const { createdAt, details, sessionId } = sessionRecords;
  const carries = tag.map((each) =>
    exists(
      db
        .select({ tag: sessionRecordTags.tag })
        .from(sessionRecordTags)
        .where(and(eq(sessionRecordTags.tag, each), eq(sessionRecordTags.sessionId, sessionId))),
    ),
  );
  return db
    .select({
      sessionId,
      name: sql<string | null>`json_extract(${details}, '$.name')`,
      state: sessionRecords.state,
      enteredAt: sessionRecords.enteredAt,
      hostId: sessionRecords.hostId,
      personaId: sessionRecords.personaId,
      repository: sessionRecords.repository,
      tags: sql`json_extract(${details}, '$.tags')`.mapWith((tags) => listed.tags.parse(JSON.parse(tags))),
      openTurnIds: sql`json_extract(${details}, '$.openTurnIds')`.mapWith((turnIds) =>
        listed.openTurnIds.parse(JSON.parse(turnIds)),
      ),
      lastTurnId: sessionRecords.lastTurnId,
      lastTurnState: sessionRecords.lastTurnState,
      lastTurnAt: sessionRecords.lastTurnAt,
      createdAt,
    })
    .from(sessionRecords)
    .where(
      and(
        sql`${sessionRecords.isOpen} = 1`,
        ...carries,
        ne(sessionRecords.state, "Archived"),
        notExists(
          db
            .select({ sessionId: prebuildRecords.sessionId })
            .from(prebuildRecords)
            .where(eq(prebuildRecords.sessionId, sessionId)),
        ),
        after === undefined ? undefined : lt(sql`(${createdAt}, ${sessionId})`, positionOf(after)),
      ),
    )
    .orderBy(desc(createdAt), desc(sessionId))
    .limit(limit + 1)
    .all();
};

type OpenRow = ReturnType<typeof selectOpen>[number];

const selectTurns = (db: TenantDb, { openTurnIds, lastTurnId, lastTurnState }: OpenRow) => {
  const { details, hostId, state, turnId, updatedAt } = turnRecords;
  const reason = sql<string | null>`json_extract(${details}, '$.failure.reason')`;
  return (lastTurnState === "Failed" ? [...openTurnIds, lastTurnId] : openTurnIds).map((each) => {
    const turn = db
      .select({ turnId, state, hostId, updatedAt, reason })
      .from(turnRecords)
      .where(eq(turnId, each))
      .get();
    if (turn === undefined) throw new Error(`turn ${each} has no row`);
    return turn;
  });
};

type TurnRow = ReturnType<typeof selectTurns>[number];
type Shown = { state: string; at: string };

const statusOf = (
  row: OpenRow,
  turns: readonly TurnRow[],
  lined: number,
  silentSince: ReadonlyMap<string, number>,
): SessionStatus => {
  const shown = (state: string, at: number, onHost: string | null): Shown => {
    const heardAt = onHost === null ? undefined : silentSince.get(onHost);
    return heardAt === undefined ? { state, at: iso(at) } : { state: "Unknown", at: iso(Math.max(at, heardAt)) };
  };
  const { sessionId, name, hostId, personaId, repository, tags, lastTurnId } = row;
  const session = shown(row.state, row.enteredAt, UNKNOWN_SESSION_STATES.includes(row.state) ? hostId : null);
  const last = turns.find(({ turnId }) => turnId === lastTurnId);
  const lastTurn =
    last === undefined
      ? shown(row.lastTurnState, row.lastTurnAt, null)
      : shown(last.state, last.updatedAt, inFlight(last) ? last.hostId : null);
  return SessionStatusSchema.parse({
    sessionId,
    label: name ?? sessionId,
    state: session.state,
    enteredAt: session.at,
    personaId,
    repository,
    tags,
    lastTurn: { turnId: lastTurnId, state: lastTurn.state, changedAt: lastTurn.at, reason: last?.reason },
    waitingTurns: behindFirst(turns) + lined,
  });
};

const behindFirst = (turns: readonly { state: string }[]): number => turns.filter(inFlight).slice(1).length;

const countLined = (db: TenantDb, sessionId: string): number =>
  db.select({ turns: count() }).from(lineTurns).where(eq(lineTurns.sessionId, sessionId)).get()?.turns ?? 0;

export const placedStatuses = (
  db: TenantDb,
  filter: StatusFilter,
  silentSince: ReadonlyMap<string, number>,
): ListedStatus[] => {
  const rows = selectOpen(db, filter);
  return rows.map((row) => ({
    createdAt: row.createdAt,
    status: statusOf(row, selectTurns(db, row), countLined(db, row.sessionId), silentSince),
  }));
};

export const queuedStartIds = (db: TenantDb, { tag = [], limit, after }: StatusFilter): string[] => {
  const { createdAt, input, sessionId } = queuedStarts;
  const tags = db.select({ value: sql`value` }).from(sql`json_each(${input}, '$.tags')`);
  return db
    .select({ sessionId })
    .from(queuedStarts)
    .where(
      and(
        ...tag.map((each) => inArray(sql`${each}`, tags)),
        after === undefined ? undefined : lt(sql`(${createdAt}, ${sessionId})`, positionOf(after)),
      ),
    )
    .orderBy(desc(createdAt), desc(sessionId))
    .limit(limit + 1)
    .all()
    .map((row) => row.sessionId);
};

export const queuedStatus = ({ session, turns }: { session: Session; turns: readonly Turn[] }): ListedStatus => {
  const { sessionId, name, createdAt, state, personaId, repository, tags, lastTurn } = session;
  const failure = lastTurn.state === "Failed" ? { reason: lastTurn.reason, changedAt: lastTurn.failedAt } : {};
  return {
    createdAt,
    status: SessionStatusSchema.parse({
      sessionId,
      label: name ?? sessionId,
      state,
      enteredAt: iso(createdAt),
      personaId,
      repository,
      tags,
      lastTurn: { turnId: lastTurn.turnId, state: lastTurn.state, changedAt: iso(lastTurn.updatedAt), ...failure },
      waitingTurns: behindFirst(turns),
    }),
  };
};
