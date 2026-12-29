import type { D1Database, R2Bucket } from "@cloudflare/workers-types/index.ts";
import { HarnessSchema } from "@tumpel/schemas";
import { and, asc, eq, gt, inArray, lt, lte } from "drizzle-orm";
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

const CopyTurnSchema = z.object({ type: z.literal("CopyTurn"), run: z.string(), turn: OldTurnSchema.nullable() });
export type CopyTurn = z.infer<typeof CopyTurnSchema>;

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

const TURNS_PER_READ = 1000;
const TENANT_MS = 30_000;
const TRIES = 8;
const LINES_PER_FILE = 200;
const BYTES_PER_FILE = 262_144;
const LOOKS_AT_ONCE = 6;
const KEYS_PER_DELETE = 1000;

export const RANGES = ["", ..."123456789abcdef"];

export const rangeOf = (turnId: string): string => RANGES.findLast((start) => turnId >= start) ?? "";

export const endedAfter = (storage: DurableStorage, after: string, limit: number): string[] => {
  const end = RANGES.find((start) => start > after);
  return durableDb(storage, { turnRecords })
    .select({ turnId: turnRecords.turnId })
    .from(turnRecords)
    .where(
      and(
        gt(turnRecords.turnId, after),
        end === undefined ? undefined : lt(turnRecords.turnId, end),
        inArray(turnRecords.state, ["Completed", "Failed"]),
        gt(turnRecords.lineCount, 0),
      ),
    )
    .orderBy(asc(turnRecords.turnId))
    .limit(limit)
    .all()
    .map(({ turnId }) => turnId);
};

const withRow = async (db: D1Database, tenantId: string, after: string, last: string): Promise<Set<string>> => {
  const { turnId } = turnTranscripts;
  const rows = centralDb(db)
    .select({ turnId })
    .from(turnTranscripts)
    .where(and(eq(turnTranscripts.tenantId, tenantId), gt(turnId, after), lte(turnId, last)))
    .all();
  return new Set((await rowsOf(rows)).map((row) => row.turnId));
};

export const oldTurnAfter = async (
  storage: DurableStorage,
  records: TenantRecords,
  db: D1Database | null,
  tenantId: string,
  after: string,
): Promise<OldTurn | null> => {
  for (let at = after; ; ) {
    const ended = endedAfter(storage, at, TURNS_PER_READ);
    const last = ended.at(-1);
    if (last === undefined) return null;
    const stored = db === null ? new Set<string>() : await withRow(db, tenantId, at, last);
    for (const each of ended) {
      const turn = stored.has(each) ? null : records.turn(each);
      if (turn === null) continue;
      const { sessionId, turnId, hostId, lineCount, updatedAt: endedAt } = turn;
      const harness = HarnessSchema.parse(records.presentSession(sessionId).harness);
      const before = records.linesBefore(turn);
      const lines = { firstLineSeq: before + 1, lastLineSeq: before + lineCount };
      return { tenantId, sessionId, turnId, hostId, harness, ...lines, endedAt };
    }
    at = last;
  }
};

type OldFile = { storageKey: string; firstLineSeq: number; lastLineSeq: number; size: number };

const likelyFiles = (last: number): [number, number][] => [
  [last, 1],
  [last, 2],
  [last - 1, 1],
  [last - 2, 1],
  [last - 3, 1],
  [last - 4, 1],
];

const filesEndingAt = (last: number): [number, number][] =>
  Array.from({ length: LINES_PER_FILE }, (_, more) => [last, more + 1]);

const oldFiles = async (store: R2Bucket, turn: OldTurn): Promise<OldFile[] | null> => {
  const { tenantId, sessionId, turnId } = turn;
  const newestFirst: OldFile[] = [];
  const found = new Map<number, OldFile>();
  const looked = new Set<string>();
  const look = async (storageKey: string, firstLineSeq: number, lastLineSeq: number): Promise<void> => {
    looked.add(storageKey);
    const head = await fromStore(store.head(storageKey));
    if (head) found.set(lastLineSeq, { storageKey, firstLineSeq, lastLineSeq, size: head.size });
  };
  for (let last = turn.lastLineSeq; last >= turn.firstLineSeq; ) {
    const file = found.get(last);
    if (file) {
      newestFirst.push(file);
      last = file.firstLineSeq - 1;
      continue;
    }
    const looks = new Map<string, [number, number]>();
    for (const [end, lines] of [...likelyFiles(last), ...filesEndingAt(last)]) {
      const first = end - lines + 1;
      const storageKey = chunkKey(tenantId, sessionId, turnId, first, end);
      if (first >= turn.firstLineSeq && !looked.has(storageKey)) looks.set(storageKey, [first, end]);
      if (looks.size === LOOKS_AT_ONCE) break;
    }
    if (looks.size === 0) {
      console.error(
        `TranscriptNotCopied: turn ${turnId} of tenant ${tenantId} has no old file that ends at line ${last}, and stays with today's reader`,
      );
      return null;
    }
    await Promise.all([...looks].map(([storageKey, [first, end]]) => look(storageKey, first, end)));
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

export const takeCopyWork = async (
  env: TranscriptStores & { TENANT: { getByName(tenantId: string): OldTurns } },
  { tenantId, work }: CopyMessage,
  attempt: number,
): Promise<void> => {
  const { turn } = work;
  if (work.type === "DiscardCopy") return discardCopy(env, work.turn);
  const givesUp = attempt > TRIES;
  if (turn !== null)
    await copyTranscript(env, turn).catch((error: unknown) => {
      if (!givesUp) throw error;
      console.error(
        `TranscriptNotCopied: turn ${turn.turnId} of tenant ${tenantId} failed ${attempt} times and stays with today's reader: ${errorOf(error).message}`,
      );
    });
  await within(TENANT_MS, "the tenant", env.TENANT.getByName(tenantId).oldTurnCopied(work, givesUp));
};
