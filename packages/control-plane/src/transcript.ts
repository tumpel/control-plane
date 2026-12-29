import type { R2Bucket, R2Object } from "@cloudflare/workers-types/index.ts";
import {
  type TranscriptAppendedSchema,
  type TranscriptCursorResultSchema,
  TranscriptLineSchema,
  type TranscriptPageSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import {
  type Compactor,
  type CompactPart,
  compactText,
  type HarnessResult,
  HarnessResultSchema,
  parsedJson,
  partsOf,
  type ReportedCost,
  ReportedCostSchema,
} from "./compact.ts";
import {
  encodeLines,
  fromStore,
  linesKey,
  newestTranscripts,
  type ReadLine,
  type TranscriptOwner,
  type TranscriptStores,
  type TurnOutcome,
  type TurnTranscript,
  textIn,
  transcriptsBetween,
} from "./turn-transcripts.ts";

export type TranscriptLine = z.infer<typeof TranscriptLineSchema>;
export type TranscriptPage = z.infer<typeof TranscriptPageSchema>;
export type TranscriptCursor = NonNullable<z.infer<typeof TranscriptCursorResultSchema>["cursor"]>;

const LINE_SEQ_DIGITS = 16;

const paddedLineSeq = (lineSeq: number): string => String(lineSeq).padStart(LINE_SEQ_DIGITS, "0");

export const transcriptPrefix = (tenantId: string, sessionId: string): string =>
  `${tenantId}/transcripts/${sessionId}/`;

export const chunkKey = (
  tenantId: string,
  sessionId: string,
  turnId: string,
  firstLineSeq: number,
  lastLineSeq: number,
): string =>
  `${transcriptPrefix(tenantId, sessionId)}${paddedLineSeq(lastLineSeq)}-${paddedLineSeq(firstLineSeq)}-${turnId}.jsonl`;

const keysEndingAfter = (prefix: string, lineSeq: number): string => `${prefix}${paddedLineSeq(lineSeq)}~`;

export type ResultChunk = {
  storageKey: string;
  firstLineSeq: number;
  lastLineSeq: number;
  turnId: string;
  size: number;
  result: HarnessResult | undefined;
  cost: ReportedCost;
};

export const resultMetadata = ({ result, cost }: TurnOutcome): Record<string, string> => ({
  ...(result === undefined ? {} : { harnessResult: result }),
  cost: String(cost),
});

const STORED_CHUNK = /^(\d+)-(\d+)-(.+)\.jsonl$/;

const storedChunk = (prefix: string, { key: storageKey, size, customMetadata }: R2Object): ResultChunk => {
  const match = STORED_CHUNK.exec(storageKey.slice(prefix.length));
  if (match === null || match[3] === undefined)
    throw new Error(`transcript object ${storageKey} is not named <lastLineSeq>-<firstLineSeq>-<turnId>.jsonl`);
  return {
    storageKey,
    lastLineSeq: Number(match[1]),
    firstLineSeq: Number(match[2]),
    turnId: match[3],
    size,
    result: HarnessResultSchema.optional().parse(customMetadata?.harnessResult),
    cost: ReportedCostSchema.parse(customMetadata?.cost ?? "Unknown"),
  };
};

export async function* chunksAfter(store: R2Bucket, prefix: string, after: number): AsyncGenerator<ResultChunk> {
  for (let startAfter = keysEndingAfter(prefix, after); ; ) {
    const listed = await store.list({ prefix, startAfter, include: ["customMetadata"] });
    for (const object of listed.objects) yield storedChunk(prefix, object);
    const last = listed.objects.at(-1);
    if (!listed.truncated || last === undefined) return;
    startAfter = last.key;
  }
}

async function* chunksBetween(
  store: R2Bucket,
  { tenantId, sessionId }: TranscriptOwner,
  from: number,
  to: number,
): AsyncGenerator<ResultChunk> {
  if (from >= to) return;
  for await (const chunk of chunksAfter(store, transcriptPrefix(tenantId, sessionId), from)) {
    if (chunk.firstLineSeq > to) return;
    yield chunk;
  }
}

export const deletePrefix = async (store: R2Bucket, prefix: string): Promise<void> => {
  for (;;) {
    const listed = await store.list({ prefix });
    if (listed.objects.length > 0) await store.delete(listed.objects.map((object) => object.key));
    if (!listed.truncated) return;
  }
};

const decodeLines = (text: string): TranscriptLine[] =>
  text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => TranscriptLineSchema.parse(JSON.parse(line)));

export const DEFAULT_PAGE_BYTES = 32768;

type PageLine = TranscriptLine & { parts?: CompactPart[] };

export interface Page {
  lines: PageLine[];
  cursor: number;
  bytes: number;
  full: boolean;
}

export const emptyPage = (after: number): Page => ({ lines: [], cursor: after, bytes: 0, full: false });

type StoredFile = { lines: TranscriptLine[]; size: number };

const readFile = async (store: R2Bucket, storageKey: string): Promise<StoredFile> => {
  const { text, size } = await textIn(store, storageKey);
  return { lines: decodeLines(text), size };
};

type FileHead = { storageKey: string; firstLineSeq: number; size: number };

const headOf = async (store: R2Bucket, row: TurnTranscript, file: number): Promise<FileHead> => {
  const storageKey = linesKey(row, file);
  const head = await fromStore(store.head(storageKey));
  if (head === null) throw new Error(`transcript file ${storageKey} is missing from the store`);
  return { storageKey, firstLineSeq: Number(head.customMetadata?.firstLineSeq), size: head.size };
};

const fileHolding = async (store: R2Bucket, row: TurnTranscript, lineSeq: number): Promise<number> => {
  if (lineSeq <= row.firstLineSeq) return 1;
  const startsBy = async (file: number): Promise<boolean> => (await headOf(store, row, file)).firstLineSeq <= lineSeq;
  let [holding, beyond] = (await startsBy(row.fileCount)) ? [row.fileCount, row.fileCount + 1] : [1, row.fileCount];
  while (beyond - holding > 1) {
    const middle = Math.floor((holding + beyond) / 2);
    if (await startsBy(middle)) holding = middle;
    else beyond = middle;
  }
  return holding;
};

export async function* filesAfter(
  { DB, STORE }: TranscriptStores,
  owner: TranscriptOwner,
  turnId: string | null,
  after: number,
  last: number,
): AsyncGenerator<StoredFile> {
  let at = after;
  const unread = async (storageKey: string): Promise<StoredFile> => {
    const { lines, size } = await readFile(STORE, storageKey);
    const own = lines.filter(({ lineSeq }) => lineSeq > at && lineSeq <= last);
    at = own.at(-1)?.lineSeq ?? at;
    return { lines: own, size };
  };
  async function* listed(to: number): AsyncGenerator<StoredFile> {
    for await (const chunk of chunksBetween(STORE, owner, at, to)) {
      if (turnId !== null && chunk.turnId !== turnId) return;
      yield unread(chunk.storageKey);
    }
  }
  for await (const row of transcriptsBetween(DB, owner, turnId, after, last)) {
    yield* listed(row.firstLineSeq - 1);
    for (let file = await fileHolding(STORE, row, at + 1); file <= row.fileCount && at < last; file += 1)
      yield unread(linesKey(row, file));
  }
  yield* listed(last);
}

const END_BYTES = 800_000;
const END_LINES = 4_000;
const FILES_AT_ONCE = 6;
const END_CHARS = 100_000;

type TranscriptEnd = { transcript: string; lastAnswer: string };

const endingIn = (texts: readonly string[]): string => texts.join("\n").slice(-END_CHARS).toWellFormed();

const lastAnswerIn = (parts: readonly CompactPart[]): string => {
  const said = parts.filter(({ kind }) => kind !== "Report");
  const last = said.findLastIndex(({ kind }) => kind === "Text");
  const before = said.slice(0, Math.max(last, 0)).findLastIndex(({ kind }) => kind !== "Text");
  return endingIn([compactText(said.slice(before + 1, last + 1))]);
};

export const endOf = (lines: readonly TranscriptLine[], compact: Compactor | null, turnId: string): TranscriptEnd => {
  if (compact === null) {
    const ofTurn = lines.filter((line) => line.turnId === turnId);
    return {
      transcript: endingIn(lines.map(({ text }) => text)),
      lastAnswer: endingIn(ofTurn.map(({ text }) => text)),
    };
  }
  const read = lines.flatMap(({ turnId, text }) => {
    const parsed = parsedJson(text);
    const parts = parsed.ok ? compact(parsed.value) : [];
    return parts.length === 0 ? [] : [{ turnId, parts }];
  });
  return {
    transcript: endingIn(read.map(({ parts }) => compactText(parts))),
    lastAnswer: lastAnswerIn(read.flatMap((line) => (line.turnId === turnId ? line.parts : []))),
  };
};

async function* newestFiles(
  { DB, STORE }: TranscriptStores,
  owner: TranscriptOwner,
  oldest: number,
  last: number,
): AsyncGenerator<FileHead> {
  async function* listed(from: number, to: number): AsyncGenerator<FileHead> {
    const chunks: FileHead[] = [];
    for await (const chunk of chunksBetween(STORE, owner, from, to)) chunks.push(chunk);
    yield* chunks.toReversed();
  }
  let at = last;
  for (const row of await newestTranscripts(DB, owner, oldest, last)) {
    yield* listed(row.lastLineSeq, at);
    for (let file = row.fileCount; file > 0; file -= FILES_AT_ONCE) {
      const files = Array.from({ length: Math.min(file, FILES_AT_ONCE) }, (_, back) => file - back);
      yield* await Promise.all(files.map((each) => headOf(STORE, row, each)));
    }
    at = row.firstLineSeq - 1;
  }
  yield* listed(oldest, at);
}

export const readEnd = async (
  stores: TranscriptStores,
  owner: TranscriptOwner,
  compact: Compactor | null,
  { turnId, lastLineSeq }: { turnId: string; lastLineSeq: number },
): Promise<TranscriptEnd> => {
  const oldest = Math.max(0, lastLineSeq - END_LINES);
  const newestFirst: string[] = [];
  let bytes = 0;
  for await (const { storageKey, firstLineSeq, size } of newestFiles(stores, owner, oldest, lastLineSeq)) {
    bytes += size;
    if (newestFirst.length > 0 && bytes > END_BYTES) break;
    newestFirst.push(storageKey);
    if (firstLineSeq <= oldest + 1) break;
  }
  const files = await Promise.all(newestFirst.toReversed().map((storageKey) => readFile(stores.STORE, storageKey)));
  return endOf(
    files.flatMap(({ lines }) => lines),
    compact,
    turnId,
  );
};

const PARTS_PER_LINE = 1000;

const compactLine = (line: TranscriptLine, parts: CompactPart[], withParts: boolean): PageLine | null => {
  if (parts.length === 0) return null;
  const kept = { ...line, text: compactText(parts) };
  return withParts && parts.length <= PARTS_PER_LINE ? { ...kept, parts } : kept;
};

export const pageOf = (
  page: Page,
  read: TranscriptLine[],
  compact: Compactor | null,
  limit: number | null,
  maxBytes: number,
  withParts = true,
): Page => {
  const encoder = new TextEncoder();
  const bytesOf = (line: PageLine): number => {
    if (compact === null) return encodeLines([line]).byteLength;
    return encoder.encode(line.text).byteLength;
  };
  const lines = [...page.lines];
  let { bytes, cursor } = page;
  const done = (full: boolean): Page => ({ lines, cursor, bytes, full });
  for (const line of read) {
    const kept =
      compact === null ? line : compactLine(line, partsOf(compact, line.text, parsedJson(line.text)), withParts);
    if (kept !== null) {
      const size = bytesOf(kept);
      if (lines.length > 0 && bytes + size > maxBytes) return done(true);
      bytes += size;
      lines.push(kept);
    }
    cursor = line.lineSeq;
    if (limit !== null && lines.length >= limit) return done(true);
  }
  return done(false);
};

interface CompactTranscriptLine {
  lineSeq: number;
  text: string;
  parts?: CompactPart[] | undefined;
  createdAt: number;
  durationMs: number;
}

interface CompactTranscriptTurn {
  turnId: string;
  lines: CompactTranscriptLine[];
  startedAt: number;
  endedAt: number;
}

const byTurn = (lines: readonly PageLine[]): CompactTranscriptTurn[] => {
  const turns: CompactTranscriptTurn[] = [];
  let previousAt: number | null = null;
  for (const { turnId, lineSeq, text, parts, createdAt } of lines) {
    const last = turns.at(-1);
    const durationMs = previousAt === null ? 0 : createdAt - previousAt;
    const line: CompactTranscriptLine = { lineSeq, text, parts, createdAt, durationMs };
    if (last !== undefined && last.turnId === turnId) {
      last.lines.push(line);
      last.endedAt = createdAt;
    } else {
      turns.push({ turnId, lines: [line], startedAt: createdAt, endedAt: createdAt });
    }
    previousAt = createdAt;
  }
  return turns;
};

export const transcriptPage = (
  page: Page,
  compact: boolean,
  cursor: Pick<TranscriptCursor, "sessionState" | "lastLineSeq" | "inFlight">,
  sessionId: string,
): TranscriptPage => {
  const finished = !cursor.inFlight && page.cursor >= cursor.lastLineSeq;
  if (compact) {
    return {
      form: "Compact",
      sessionId,
      sessionState: cursor.sessionState,
      turns: byTurn(page.lines),
      cursor: page.cursor,
      finished,
    };
  }
  return {
    form: "Raw",
    sessionState: cursor.sessionState,
    lines: page.lines,
    cursor: page.cursor,
    finished,
  };
};

export const transcriptBatchFrame = (
  lines: ReadLine[],
  compact: boolean,
  {
    sessionId,
    turnId,
    after,
    sessionState,
    lastLineSeq,
  }: {
    sessionId: string;
    turnId: string;
    after: number;
    sessionState: TranscriptCursor["sessionState"];
    lastLineSeq: number;
  },
): z.infer<typeof TranscriptAppendedSchema> => {
  const page = emptyPage(lastLineSeq);
  for (const { line, parts } of lines) {
    const kept = compact ? compactLine(line, parts, true) : line;
    if (kept !== null) page.lines.push(kept);
  }
  return {
    event: "TranscriptAppended",
    sessionId,
    turnId,
    after,
    page: transcriptPage(page, compact, { sessionState, lastLineSeq, inFlight: true }, sessionId),
  };
};
