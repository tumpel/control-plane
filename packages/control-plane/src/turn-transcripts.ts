import type { D1Database, R2Bucket } from "@cloudflare/workers-types/index.ts";
import type { LineBatchSchema } from "@tumpel/internal";
import { and, asc, desc, eq, gt, lte } from "drizzle-orm";
import { z } from "zod";
import { errorOf } from "./backoff.ts";
import {
  addCost,
  type Compact,
  compactOf,
  compactorOf,
  type Harness,
  type HarnessResult,
  HarnessResultSchema,
  harnessResultOf,
  parsedJson,
  ReportedCostSchema,
  reportedCost,
} from "./compact.ts";
import { turnTranscripts } from "./db/central-schema.ts";
import { centralDb } from "./db/client.ts";
import type { TranscriptLine } from "./transcript.ts";
import { within } from "./within.ts";

export type TranscriptStores = { DB: D1Database; STORE: R2Bucket };
export type TranscriptOwner = { tenantId: string; sessionId: string };

const WorkSchema = z.object({
  toolCalls: z.int(),
  failedToolCalls: z.int(),
  answerLineSeq: z.int().optional(),
});
type Work = z.infer<typeof WorkSchema>;

const OutcomeSchema = z.object({
  result: HarnessResultSchema.optional(),
  cost: ReportedCostSchema,
  work: WorkSchema.optional(),
});
export type TurnOutcome = z.infer<typeof OutcomeSchema>;

export type TurnTranscript = Omit<typeof turnTranscripts.$inferSelect, "harness" | "outcome"> & {
  harness: Harness;
  outcome: TurnOutcome;
};

export type LineBatch = z.infer<typeof LineBatchSchema>;
export interface EventLines {
  lines(batch: LineBatch): Promise<void>;
}

export type ReadLine = { line: TranscriptLine; compacted: Compact };

const CALL_MS = 10_000;
const ROWS = 100;

export const rowsOf = <Answer>(query: PromiseLike<Answer>): Promise<Answer> =>
  within(CALL_MS, "the table of transcripts", Promise.resolve(query));

export const fromStore = <Answer>(answer: Promise<Answer>): Promise<Answer> =>
  within(CALL_MS, "the transcript store", answer);

const toTranscript = ({ harness, outcome, ...row }: typeof turnTranscripts.$inferSelect): TurnTranscript => ({
  ...row,
  harness: harness as Harness,
  outcome: OutcomeSchema.parse(JSON.parse(outcome)),
});

export const linesKey = ({ tenantId, turnId }: Pick<TurnTranscript, "tenantId" | "turnId">, file: number): string =>
  `${tenantId}/lines/${turnId}/${file}.jsonl`;

export const transcriptOf = async (db: D1Database, turnId: string): Promise<TurnTranscript | undefined> => {
  const row = await rowsOf(
    centralDb(db).select().from(turnTranscripts).where(eq(turnTranscripts.turnId, turnId)).get(),
  );
  return row && toTranscript(row);
};

export const openTranscript = async (
  db: D1Database,
  {
    hostId,
    lastLineSeq,
    ...turn
  }: Pick<TurnTranscript, "turnId" | "tenantId" | "hostId" | "sessionId" | "harness" | "lastLineSeq">,
  now: number,
): Promise<void> => {
  const start = { hostId, isOpen: 1, firstLineSeq: lastLineSeq + 1, lastLineSeq, updatedAt: now };
  const work = compactorOf(turn.harness) === null ? undefined : workOf([]);
  const outcome = JSON.stringify({ cost: "None", work } satisfies TurnOutcome);
  await rowsOf(
    centralDb(db)
      .insert(turnTranscripts)
      .values({ ...turn, ...start, fileCount: 0, outcome })
      .onConflictDoUpdate({ target: turnTranscripts.turnId, set: start, setWhere: eq(turnTranscripts.fileCount, 0) })
      .run(),
  );
};

export const closeTranscript = async (
  db: D1Database,
  turnId: string,
  now: number,
): Promise<TurnTranscript | undefined> => {
  const closed = centralDb(db)
    .update(turnTranscripts)
    .set({ isOpen: 0, updatedAt: now })
    .where(eq(turnTranscripts.turnId, turnId))
    .returning()
    .get();
  const row = await rowsOf(closed);
  return row && toTranscript(row);
};

const ofSession = ({ tenantId, sessionId }: TranscriptOwner) =>
  and(eq(turnTranscripts.tenantId, tenantId), eq(turnTranscripts.sessionId, sessionId));

const holding = (from: number, to: number) =>
  and(gt(turnTranscripts.fileCount, 0), gt(turnTranscripts.lastLineSeq, from), lte(turnTranscripts.firstLineSeq, to));

export async function* transcriptsBetween(
  db: D1Database,
  owner: TranscriptOwner,
  turnId: string | null,
  after: number,
  last: number,
): AsyncGenerator<TurnTranscript> {
  const ofTurn = turnId === null ? undefined : eq(turnTranscripts.turnId, turnId);
  for (let at = after; ; ) {
    const page = await rowsOf(
      centralDb(db)
        .select()
        .from(turnTranscripts)
        .where(and(ofSession(owner), ofTurn, holding(at, last)))
        .orderBy(asc(turnTranscripts.firstLineSeq))
        .limit(ROWS)
        .all(),
    );
    yield* page.map(toTranscript);
    const final = page.at(-1);
    if (final === undefined || page.length < ROWS) return;
    at = final.lastLineSeq;
  }
}

export const newestTranscripts = async (
  db: D1Database,
  owner: TranscriptOwner,
  after: number,
  last: number,
): Promise<TurnTranscript[]> => {
  const rows = centralDb(db)
    .select()
    .from(turnTranscripts)
    .where(and(ofSession(owner), holding(after, last)))
    .orderBy(desc(turnTranscripts.firstLineSeq))
    .all();
  return (await rowsOf(rows)).map(toTranscript);
};

export const sessionFiles = async (db: D1Database, owner: TranscriptOwner): Promise<string[]> => {
  const { turnId, tenantId, fileCount } = turnTranscripts;
  const rows = centralDb(db)
    .select({ turnId, tenantId, fileCount })
    .from(turnTranscripts)
    .where(ofSession(owner))
    .all();
  return (await rowsOf(rows)).flatMap((row) =>
    Array.from({ length: row.fileCount + 1 }, (_, at) => linesKey(row, at + 1)),
  );
};

export const forgetTranscripts = async (db: D1Database, owner: TranscriptOwner): Promise<void> => {
  await rowsOf(centralDb(db).delete(turnTranscripts).where(ofSession(owner)).run());
};

export const encodeLines = (lines: readonly TranscriptLine[]): Uint8Array =>
  new TextEncoder().encode(lines.map((line) => `${JSON.stringify(line)}\n`).join(""));

const StoredLineSchema: z.ZodType<TranscriptLine> = z.object({
  tenantId: z.string(),
  sessionId: z.string(),
  turnId: z.string(),
  lineSeq: z.int(),
  text: z.string(),
  createdAt: z.int(),
});

const decodeLines = (text: string): TranscriptLine[] =>
  text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => StoredLineSchema.parse(JSON.parse(line)));

export const readFile = async (
  store: R2Bucket,
  storageKey: string,
): Promise<{ lines: TranscriptLine[]; size: number }> => {
  const object = await fromStore(store.get(storageKey));
  if (object === null) throw new Error(`transcript file ${storageKey} is missing from the store`);
  return { lines: decodeLines(await fromStore(object.text())), size: object.size };
};

const lastResult = (harness: Harness, values: readonly unknown[]): HarnessResult | undefined => {
  const readResult = harnessResultOf(harness);
  if (readResult === null) return undefined;
  for (const value of values.toReversed()) {
    const result = readResult(value);
    if (result !== null) return result;
  }
  return undefined;
};

const workOf = (read: readonly ReadLine[]): Work => {
  const work: Work = { toolCalls: 0, failedToolCalls: 0 };
  for (const { line, compacted } of read) {
    work.failedToolCalls += compacted.outcomes.filter(({ failed }) => failed).length;
    for (const { kind } of compacted.parts) {
      if (kind === "Text") work.answerLineSeq ??= line.lineSeq;
      if (kind !== "ToolCall") continue;
      work.toolCalls += 1;
      work.answerLineSeq = undefined;
    }
  }
  return work;
};

const addWork = (sum: Work, work: Work): Work => ({
  toolCalls: sum.toolCalls + work.toolCalls,
  failedToolCalls: sum.failedToolCalls + work.failedToolCalls,
  answerLineSeq: work.toolCalls > 0 ? work.answerLineSeq : (sum.answerLineSeq ?? work.answerLineSeq),
});

export const readLines = (
  harness: Harness,
  lines: readonly TranscriptLine[],
): { read: ReadLine[]; outcome: TurnOutcome } => {
  const compactor = compactorOf(harness);
  const printed = lines.map((line) => ({ line, json: parsedJson(line.text) }));
  const read = printed.map(({ line, json }) => ({
    line,
    compacted: compactor === null ? { parts: [], outcomes: [] } : compactOf(compactor, line.text, json),
  }));
  const values = printed.flatMap(({ json }) => (json.ok ? [json.value] : []));
  const cost = reportedCost(read.flatMap(({ compacted }) => compacted.parts));
  return { read, outcome: { result: lastResult(harness, values), cost, work: workOf(read) } };
};

export const addOutcome = (sum: TurnOutcome, { result, cost, work }: TurnOutcome): TurnOutcome => ({
  result: result ?? sum.result,
  cost: addCost(sum.cost, cost),
  work: sum.work && work && addWork(sum.work, work),
});

export type SentLines = { firstLineSeq: number; texts: readonly string[]; now: number };
type Unfit = { kind: "Held" } | { kind: "Gap" };

export const fitted = (
  { tenantId, sessionId, turnId, lastLineSeq: last }: TranscriptOwner & { turnId: string; lastLineSeq: number },
  { firstLineSeq, texts, now }: SentLines,
): Unfit | { kind: "Fits"; lines: TranscriptLine[] } => {
  if (firstLineSeq + texts.length - 1 <= last) return { kind: "Held" };
  if (firstLineSeq > last + 1) return { kind: "Gap" };
  const lines = texts
    .slice(last + 1 - firstLineSeq)
    .map((text, at) => ({ sessionId, lineSeq: last + 1 + at, tenantId, turnId, text, createdAt: now }));
  return { kind: "Fits", lines };
};

export type StoredLines = Unfit | { kind: "Closed" } | { kind: "Stored"; read: ReadLine[] };

export const storeLines = async (
  { DB, STORE }: TranscriptStores,
  row: TurnTranscript,
  sent: SentLines,
): Promise<StoredLines> => {
  if (row.isOpen === 0) return { kind: "Closed" };
  const fits = fitted(row, sent);
  if (fits.kind !== "Fits") return fits;
  const { turnId, hostId, fileCount } = row;
  const storageKey = linesKey(row, fileCount + 1);
  const firstLineSeq = row.lastLineSeq + 1;
  const customMetadata = {
    firstLineSeq: String(firstLineSeq),
    lastLineSeq: String(row.lastLineSeq + fits.lines.length),
  };
  const onlyIf = { etagDoesNotMatch: "*" };
  const put = await fromStore(STORE.put(storageKey, encodeLines(fits.lines), { customMetadata, onlyIf }));
  const lines = put === null ? (await readFile(STORE, storageKey)).lines : fits.lines;
  const { read, outcome } = readLines(row.harness, lines);
  const counted = await rowsOf(
    centralDb(DB)
      .update(turnTranscripts)
      .set({
        lastLineSeq: row.lastLineSeq + lines.length,
        fileCount: fileCount + 1,
        outcome: JSON.stringify(addOutcome(row.outcome, outcome)),
        updatedAt: sent.now,
      })
      .where(
        and(
          eq(turnTranscripts.turnId, turnId),
          eq(turnTranscripts.hostId, hostId),
          eq(turnTranscripts.isOpen, 1),
          eq(turnTranscripts.fileCount, fileCount),
        ),
      )
      .returning({ turnId: turnTranscripts.turnId })
      .get(),
  );
  if (counted === undefined || lines.length < fits.lines.length)
    throw new Error(`the transcript of turn ${turnId} changed while its lines from ${firstLineSeq} were stored`);
  return { kind: "Stored", read };
};

export const tellFollowers = async (
  channel: EventLines,
  harness: Harness,
  read: readonly ReadLine[],
): Promise<void> => {
  const [first] = read;
  if (first === undefined) return;
  const { sessionId, turnId, lineSeq: firstLineSeq, createdAt } = first.line;
  const lines = read.map(({ line }) => line.text);
  const batch = { sessionId, turnId, harness, firstLineSeq, lines, storedAt: new Date(createdAt).toISOString() };
  await within(CALL_MS, "the event channel", channel.lines(batch)).catch((error: unknown) => {
    console.error(
      `LiveLinesLost: turn ${turnId} has its lines from ${firstLineSeq} stored, and followers read them in a page: ${errorOf(error).message}`,
    );
  });
};
