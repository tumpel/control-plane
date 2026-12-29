import type { D1Database, R2Bucket } from "@cloudflare/workers-types/index.ts";
import { HarnessSchema } from "@tumpel/schemas";
import { and, asc, eq, gt, inArray, lte } from "drizzle-orm";
import { z } from "zod";
import { errorOf } from "./backoff.ts";
import { turnTranscripts } from "./db/central-schema.ts";
import { centralDb, type DurableStorage, durableDb } from "./db/client.ts";
import { turnRecords } from "./db/tenant-schema.ts";
import type { TenantRecords } from "./tenant-records.ts";
import { chunkKey, readFiles } from "./transcript.ts";
import {
  addOutcome,
  encodeLines,
  fromStore,
  linesKey,
  readLines,
  rowsOf,
  type TranscriptStores,
  type TurnOutcome,
  transcriptOf,
} from "./turn-transcripts.ts";
import { within } from "./within.ts";

const OldTurnSchema = z.object({
  tenantId: z.string(),
  sessionId: z.string(),
  turnId: z.string(),
  hostId: z.string(),
  harness: HarnessSchema,
  firstLineSeq: z.int(),
  lastLineSeq: z.int(),
  endedAt: z.int(),
});
export type OldTurn = z.infer<typeof OldTurnSchema>;

const CopyTurnSchema = z.object({
  type: z.literal("CopyTurn"),
  run: z.string(),
  turn: OldTurnSchema.nullable(),
  others: z.array(OldTurnSchema).optional(),
});
export type CopyTurn = z.infer<typeof CopyTurnSchema>;

export const turnsOf = ({ turn, others = [] }: CopyTurn): OldTurn[] => (turn === null ? [] : [turn, ...others]);

const DiscardCopySchema = z.object({ type: z.literal("DiscardCopy"), turn: OldTurnSchema });
export type CopyWork = CopyTurn | z.infer<typeof DiscardCopySchema>;

export const CopyMessageSchema = z.object({
  tenantId: z.string(),
  workId: z.string(),
  work: z.union([CopyTurnSchema, DiscardCopySchema]),
});
export type CopyMessage = z.infer<typeof CopyMessageSchema>;

export interface OldTurns {
  oldTurnCopied(copy: CopyTurn, givesUp: boolean): Promise<void>;
}

export interface CopyLane {
  copy(turns: OldTurn[], attempt: number): Promise<void>;
}

export const TURNS_PER_COPY = 150;
const LANES = 12;
const LANE_MS = 600_000;
const LINES_A_TURN_COSTS = 15;
const TURNS_PER_READ = 1000;
const TENANT_MS = 30_000;
const TRIES = 8;
const LINES_PER_FILE = 200;
const BYTES_PER_FILE = 262_144;
const LOOKS_AT_ONCE = 6;
const KEYS_PER_DELETE = 1000;

export const endedAfter = (storage: DurableStorage, after: string, limit: number): string[] =>
  durableDb(storage, { turnRecords })
    .select({ turnId: turnRecords.turnId })
    .from(turnRecords)
    .where(
      and(
        gt(turnRecords.turnId, after),
        inArray(turnRecords.state, ["Completed", "Failed"]),
        gt(turnRecords.lineCount, 0),
      ),
    )
    .orderBy(asc(turnRecords.turnId))
    .limit(limit)
    .all()
    .map(({ turnId }) => turnId);

const withRow = async (db: D1Database, tenantId: string, after: string, last: string): Promise<Set<string>> => {
  const { turnId } = turnTranscripts;
  const rows = centralDb(db)
    .select({ turnId })
    .from(turnTranscripts)
    .where(and(eq(turnTranscripts.tenantId, tenantId), gt(turnId, after), lte(turnId, last)))
    .all();
  return new Set((await rowsOf(rows)).map((row) => row.turnId));
};

export const oldTurnsAfter = async (
  storage: DurableStorage,
  records: TenantRecords,
  db: D1Database | null,
  tenantId: string,
  after: string,
  limit: number,
): Promise<OldTurn[]> => {
  const turns: OldTurn[] = [];
  for (let at = after; ; ) {
    const ended = endedAfter(storage, at, TURNS_PER_READ);
    const last = ended.at(-1);
    if (last === undefined) return turns;
    const stored = db === null ? new Set<string>() : await withRow(db, tenantId, at, last);
    for (const each of ended) {
      const turn = stored.has(each) ? null : records.turn(each);
      if (turn === null) continue;
      const { sessionId, turnId, hostId, lineCount, updatedAt: endedAt } = turn;
      const harness = HarnessSchema.parse(records.presentSession(sessionId).harness);
      const before = records.linesBefore(turn);
      const lines = { firstLineSeq: before + 1, lastLineSeq: before + lineCount };
      turns.push({ tenantId, sessionId, turnId, hostId, harness, ...lines, endedAt });
      if (turns.length === limit) return turns;
    }
    at = last;
  }
};

type OldFile = { storageKey: string; firstLineSeq: number; lastLineSeq: number; size: number };

const fileEndingAt = async (store: R2Bucket, turn: OldTurn, lastLineSeq: number): Promise<OldFile | null> => {
  const { tenantId, sessionId, turnId } = turn;
  const look = async (firstLineSeq: number): Promise<OldFile | null> => {
    const storageKey = chunkKey(tenantId, sessionId, turnId, firstLineSeq, lastLineSeq);
    const head = await fromStore(store.head(storageKey));
    return head && { storageKey, firstLineSeq, lastLineSeq, size: head.size };
  };
  const earliest = Math.max(turn.firstLineSeq, lastLineSeq - LINES_PER_FILE + 1);
  for (let first = lastLineSeq; first >= earliest; first -= LOOKS_AT_ONCE) {
    const looks = Array.from({ length: Math.min(LOOKS_AT_ONCE, first - earliest + 1) }, (_, back) =>
      look(first - back),
    );
    const found = (await Promise.all(looks)).find((file) => file !== null);
    if (found) return found;
  }
  return null;
};

const oldFiles = async (store: R2Bucket, turn: OldTurn): Promise<OldFile[] | null> => {
  const newestFirst: OldFile[] = [];
  for (let last = turn.lastLineSeq; last >= turn.firstLineSeq; ) {
    const file = await fileEndingAt(store, turn, last);
    if (file === null) {
      console.error(
        `TranscriptNotCopied: turn ${turn.turnId} of tenant ${turn.tenantId} has no old file that ends at line ${last}, and stays with today's reader`,
      );
      return null;
    }
    newestFirst.push(file);
    last = file.firstLineSeq - 1;
  }
  return newestFirst.toReversed();
};

const joined = (files: readonly OldFile[]): OldFile[][] => {
  const groups: OldFile[][] = [];
  let bytes = 0;
  for (const file of files) {
    const group = groups.at(-1);
    const first = group?.[0];
    bytes += file.size;
    if (group && first && file.lastLineSeq - first.firstLineSeq < LINES_PER_FILE && bytes <= BYTES_PER_FILE) {
      group.push(file);
      continue;
    }
    groups.push([file]);
    bytes = file.size;
  }
  return groups;
};

const copyTranscript = async ({ DB, STORE }: TranscriptStores, turn: OldTurn): Promise<void> => {
  if ((await transcriptOf(DB, turn.turnId)) !== undefined) return;
  const found = await oldFiles(STORE, turn);
  if (found === null) return;
  const groups = joined(found);
  let outcome: TurnOutcome = { cost: "None" };
  for (const [at, group] of groups.entries()) {
    const files = await readFiles(
      STORE,
      group.map(({ storageKey }) => storageKey),
    );
    const lines = files.flatMap((file) => file.lines);
    outcome = addOutcome(outcome, readLines(turn.harness, lines).outcome);
    const customMetadata = {
      firstLineSeq: String(group.at(0)?.firstLineSeq),
      lastLineSeq: String(group.at(-1)?.lastLineSeq),
    };
    await fromStore(STORE.put(linesKey(turn, at + 1), encodeLines(lines), { customMetadata }));
  }
  const { endedAt: updatedAt, ...copied } = turn;
  const held = { fileCount: groups.length, outcome: JSON.stringify(outcome), isOpen: 0, isCopied: 1, updatedAt };
  await rowsOf(
    centralDb(DB)
      .insert(turnTranscripts)
      .values({ ...copied, ...held })
      .onConflictDoNothing()
      .run(),
  );
};

const discardCopy = async ({ DB, STORE }: TranscriptStores, turn: OldTurn): Promise<void> => {
  const { turnId, isCopied } = turnTranscripts;
  await rowsOf(
    centralDb(DB)
      .delete(turnTranscripts)
      .where(and(eq(turnId, turn.turnId), eq(isCopied, 1)))
      .run(),
  );
  const written: string[] = [];
  for (let file = 1; (await fromStore(STORE.head(linesKey(turn, file)))) !== null; file += 1)
    written.unshift(linesKey(turn, file));
  for (let at = 0; at < written.length; at += KEYS_PER_DELETE)
    await fromStore(STORE.delete(written.slice(at, at + KEYS_PER_DELETE)));
};

export const copyTranscripts = async (
  stores: TranscriptStores,
  turns: readonly OldTurn[],
  attempt: number,
): Promise<void> => {
  for (const turn of turns)
    await copyTranscript(stores, turn).catch((error: unknown) => {
      if (attempt <= TRIES) throw error;
      console.error(
        `TranscriptNotCopied: turn ${turn.turnId} of tenant ${turn.tenantId} failed ${attempt} times and stays with today's reader: ${errorOf(error).message}`,
      );
    });
};

const linesOf = ({ firstLineSeq, lastLineSeq }: OldTurn): number => lastLineSeq - firstLineSeq + 1;

export const inLanes = (turns: readonly OldTurn[]): OldTurn[][] => {
  const lanes = Array.from({ length: Math.min(LANES, turns.length) }, () => ({ cost: 0, turns: [] as OldTurn[] }));
  for (const turn of turns.toSorted((one, other) => linesOf(other) - linesOf(one))) {
    const lane = lanes.reduce((least, each) => (each.cost < least.cost ? each : least));
    lane.turns.push(turn);
    lane.cost += LINES_A_TURN_COSTS + linesOf(turn);
  }
  return lanes.map((lane) => lane.turns);
};

export const takeCopyWork = async (
  env: TranscriptStores & { TENANT: { getByName(tenantId: string): OldTurns } },
  copier: CopyLane,
  { tenantId, work }: CopyMessage,
  attempt: number,
): Promise<void> => {
  if (work.type === "DiscardCopy") return discardCopy(env, work.turn);
  const lanes = inLanes(turnsOf(work)).map((turns) => within(LANE_MS, "a copy lane", copier.copy(turns, attempt)));
  const failed = (await Promise.allSettled(lanes)).find((lane) => lane.status === "rejected");
  if (failed) throw failed.reason;
  await within(TENANT_MS, "the tenant", env.TENANT.getByName(tenantId).oldTurnCopied(work, attempt > TRIES));
};
