import type { D1Database, R2Bucket } from "@cloudflare/workers-types/index.ts";
import { HarnessSchema } from "@tumpel/schemas";
import { and, asc, eq, gt, inArray, lte } from "drizzle-orm";
import { z } from "zod";
import { errorOf } from "./backoff.ts";
import type { Harness } from "./compact.ts";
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
} from "./turn-transcripts.ts";
import { within } from "./within.ts";

export const CopyTurnSchema = z.object({ tenantId: z.string(), run: z.string(), after: z.string() });
export type CopyTurn = z.infer<typeof CopyTurnSchema>;

export type OldTurn = {
  tenantId: string;
  sessionId: string;
  turnId: string;
  hostId: string;
  harness: Harness;
  firstLineSeq: number;
  lastLineSeq: number;
  endedAt: number;
};

export interface OldTurns {
  nextOldTurn(copy: CopyTurn): Promise<OldTurn | null>;
  oldTurnCopied(copy: CopyTurn, turn: OldTurn): Promise<void>;
}

const TURNS_PER_READ = 1000;
const TENANT_MS = 30_000;
const TRIES = 10;
const LINES_PER_FILE = 200;
const BYTES_PER_FILE = 262_144;
const LOOKS_AT_ONCE = 6;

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

export const oldTurnAfter = async (
  storage: DurableStorage,
  records: TenantRecords,
  db: D1Database,
  tenantId: string,
  after: string,
): Promise<OldTurn | null> => {
  for (let at = after; ; ) {
    const ended = endedAfter(storage, at, TURNS_PER_READ);
    const last = ended.at(-1);
    if (last === undefined) return null;
    const stored = await withRow(db, tenantId, at, last);
    const turn = ended
      .filter((turnId) => !stored.has(turnId))
      .map((turnId) => records.turn(turnId))
      .find((found) => found !== null);
    if (turn) {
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

const oldFiles = async (store: R2Bucket, turn: OldTurn): Promise<OldFile[]> => {
  const newestFirst: OldFile[] = [];
  for (let last = turn.lastLineSeq; last >= turn.firstLineSeq; ) {
    const file = await fileEndingAt(store, turn, last);
    if (file === null) return [];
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

export const copyTranscript = async ({ DB, STORE }: TranscriptStores, turn: OldTurn): Promise<void> => {
  const groups = joined(await oldFiles(STORE, turn));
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
  const { tenantId, sessionId, turnId, hostId, harness, firstLineSeq, endedAt } = turn;
  const lastLineSeq = groups.length === 0 ? firstLineSeq - 1 : turn.lastLineSeq;
  const held = { firstLineSeq, lastLineSeq, fileCount: groups.length, outcome: JSON.stringify(outcome) };
  await rowsOf(
    centralDb(DB)
      .insert(turnTranscripts)
      .values({ tenantId, sessionId, turnId, hostId, harness, ...held, isOpen: 0, isCopied: 1, updatedAt: endedAt })
      .onConflictDoNothing()
      .run(),
  );
};

export const copyNextTurn = async (
  env: TranscriptStores & { TENANT: { getByName(tenantId: string): OldTurns } },
  copy: CopyTurn,
  attempts: number,
): Promise<void> => {
  const tenant = env.TENANT.getByName(copy.tenantId);
  const turn = await within(TENANT_MS, "the tenant", tenant.nextOldTurn(copy));
  if (turn === null) return;
  await copyTranscript(env, turn).catch((error: unknown) => {
    if (attempts < TRIES) throw error;
    console.error(
      `TranscriptNotCopied: turn ${turn.turnId} of tenant ${turn.tenantId} still reads from its old files, and the next release tries again: ${errorOf(error).message}`,
    );
  });
  await within(TENANT_MS, "the tenant", tenant.oldTurnCopied(copy, turn));
};
