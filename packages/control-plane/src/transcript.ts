import type { R2Bucket } from "@cloudflare/workers-types/index.ts";
import type {
  TranscriptAppendedSchema,
  TranscriptCursorResultSchema,
  TranscriptLineSchema,
  TranscriptPageSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import {
  type Compact,
  type Compactor,
  type CompactPart,
  compactOf,
  compactText,
  isShort,
  parsedJson,
  type ToolOutcome,
} from "./compact.ts";
import {
  encodeLines,
  fromStore,
  linesKey,
  newestTranscripts,
  type ReadLine,
  readFile,
  type TranscriptOwner,
  type TranscriptStores,
  type TurnTranscript,
  transcriptsBetween,
} from "./turn-transcripts.ts";

export type TranscriptLine = z.infer<typeof TranscriptLineSchema>;
export type TranscriptPage = z.infer<typeof TranscriptPageSchema>;
export type TranscriptCursor = NonNullable<z.infer<typeof TranscriptCursorResultSchema>["cursor"]>;

export const DEFAULT_PAGE_BYTES = 32768;

type PageLine = TranscriptLine & { parts?: CompactPart[] };

type PageOutcome = Pick<TranscriptLine, "turnId" | "createdAt"> & { outcome: ToolOutcome };

export interface Page {
  lines: PageLine[];
  outcomes: PageOutcome[];
  cursor: number;
  bytes: number;
  full: boolean;
}

export const emptyPage = (after: number): Page => ({
  lines: [],
  outcomes: [],
  cursor: after,
  bytes: 0,
  full: false,
});

type StoredFile = { lines: TranscriptLine[]; size: number };

type FileHead = { storageKey: string; firstLineSeq: number; size: number };

const headOf = async (store: R2Bucket, row: TurnTranscript, file: number): Promise<FileHead> => {
  const storageKey = linesKey(row, file);
  const head = await fromStore(store.head(storageKey));
  if (head === null) throw new Error(`transcript file ${storageKey} is missing from the store`);
  return { storageKey, firstLineSeq: Number(head.customMetadata?.firstLineSeq), size: head.size };
};

const FILES_AT_ONCE = 6;

const fileHolding = async (store: R2Bucket, row: TurnTranscript, lineSeq: number): Promise<number> => {
  let holding = Math.max(1, row.fileCount - (row.lastLineSeq - lineSeq));
  let last = Math.min(row.fileCount, 1 + lineSeq - row.firstLineSeq);
  while (holding < last) {
    const step = Math.ceil((last - holding) / FILES_AT_ONCE);
    const probes = Array.from({ length: Math.floor((last - holding) / step) }, (_, at) => holding + (at + 1) * step);
    const heads = await Promise.all(probes.map((file) => headOf(store, row, file)));
    const started = heads.filter(({ firstLineSeq }) => firstLineSeq <= lineSeq).length;
    if (started < probes.length) last = holding + (started + 1) * step - 1;
    holding += started * step;
  }
  return holding;
};

async function* keysBetween(
  { DB, STORE }: TranscriptStores,
  owner: TranscriptOwner,
  turnId: string | null,
  after: number,
  last: number,
): AsyncGenerator<string> {
  for await (const row of transcriptsBetween(DB, owner, turnId, after, last)) {
    const from = Math.max(after + 1, row.firstLineSeq);
    const firstFile = await fileHolding(STORE, row, from);
    const lastFile = Math.min(row.fileCount, firstFile + last - from);
    for (let file = firstFile; file <= lastFile; file += 1) yield linesKey(row, file);
  }
}

async function* readAhead(store: R2Bucket, storageKeys: AsyncIterable<string>): AsyncGenerator<StoredFile> {
  const ahead: Promise<StoredFile>[] = [];
  for await (const storageKey of storageKeys) {
    ahead.push(readFile(store, storageKey));
    void Promise.allSettled(ahead);
    if (ahead.length === FILES_AT_ONCE) yield* ahead.splice(0, 1);
  }
  yield* ahead;
}

export async function* filesAfter(
  stores: TranscriptStores,
  owner: TranscriptOwner,
  turnId: string | null,
  after: number,
  last: number,
): AsyncGenerator<StoredFile> {
  let at = after;
  for await (const { lines, size } of readAhead(stores.STORE, keysBetween(stores, owner, turnId, after, last))) {
    const own = lines.filter(({ lineSeq }) => lineSeq > at && lineSeq <= last);
    at = own.at(-1)?.lineSeq ?? at;
    yield { lines: own, size };
    if (at >= last) return;
  }
}

const END_BYTES = 800_000;
const END_LINES = 4_000;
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
    const parts = parsed.ok ? compact(parsed.value).parts : [];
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
  for (const row of await newestTranscripts(DB, owner, oldest, last)) {
    for (let file = row.fileCount; file > 0; file -= FILES_AT_ONCE) {
      const files = Array.from({ length: Math.min(file, FILES_AT_ONCE) }, (_, back) => file - back);
      yield* await Promise.all(files.map((each) => headOf(STORE, row, each)));
    }
  }
}

const readFiles = async (store: R2Bucket, storageKeys: readonly string[]): Promise<StoredFile[]> => {
  const files: StoredFile[] = [];
  for (let at = 0; at < storageKeys.length; at += FILES_AT_ONCE) {
    const batch = storageKeys.slice(at, at + FILES_AT_ONCE);
    files.push(...(await Promise.all(batch.map((storageKey) => readFile(store, storageKey)))));
  }
  return files;
};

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
  const files = await readFiles(stores.STORE, newestFirst.toReversed());
  return endOf(
    files.flatMap(({ lines }) => lines),
    compact,
    turnId,
  );
};

const PARTS_PER_LINE = 1000;
const OUTCOMES_PER_PAGE = 1000;

type Kept = Pick<Page, "lines" | "outcomes">;

const compactLine = (line: TranscriptLine, { parts, outcomes }: Compact, withParts: boolean): Kept => {
  const { turnId, lineSeq, createdAt } = line;
  const kept = { ...line, text: compactText(parts) };
  const shown = withParts ? outcomes.filter(({ callId }) => isShort(callId)) : [];
  return {
    lines: parts.length === 0 ? [] : [withParts && parts.length <= PARTS_PER_LINE ? { ...kept, parts } : kept],
    outcomes: shown.map((outcome) => ({ turnId, createdAt, outcome: { ...outcome, lineSeq } })),
  };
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
  const bytesOf = (kept: Kept): number => {
    if (compact === null) return encodeLines(kept.lines).byteLength;
    const texts = [
      ...kept.lines.map(({ text }) => text),
      ...kept.outcomes.map(({ outcome }) => JSON.stringify(outcome)),
    ];
    return encoder.encode(texts.join("")).byteLength;
  };
  const lines = [...page.lines];
  const outcomes = [...page.outcomes];
  let { bytes, cursor } = page;
  const done = (full: boolean): Page => ({ lines, outcomes, cursor, bytes, full });
  for (const line of read) {
    const kept =
      compact === null
        ? { lines: [line], outcomes: [] }
        : compactLine(line, compactOf(compact, line.text, parsedJson(line.text)), withParts);
    const size = bytesOf(kept);
    const over = bytes + size > maxBytes || outcomes.length + kept.outcomes.length > OUTCOMES_PER_PAGE;
    if (over && size > 0 && lines.length + outcomes.length > 0) return done(true);
    bytes += size;
    lines.push(...kept.lines);
    outcomes.push(...kept.outcomes);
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
  outcomes?: ToolOutcome[];
  startedAt: number;
  endedAt: number;
}

const firstLineOf = ({ lines, outcomes = [] }: CompactTranscriptTurn): number =>
  Math.min(...[...lines.slice(0, 1), ...outcomes.slice(0, 1)].map(({ lineSeq }) => lineSeq));

const byTurn = ({ lines, outcomes }: Kept): CompactTranscriptTurn[] => {
  const turns = new Map<string, CompactTranscriptTurn>();
  const turnOf = ({ turnId, createdAt }: Pick<TranscriptLine, "turnId" | "createdAt">): CompactTranscriptTurn => {
    const turn = turns.get(turnId) ?? { turnId, lines: [], startedAt: createdAt, endedAt: createdAt };
    turns.set(turnId, turn);
    return turn;
  };
  let previousAt: number | null = null;
  for (const { turnId, lineSeq, text, parts, createdAt } of lines) {
    const turn = turnOf({ turnId, createdAt });
    const durationMs = previousAt === null ? 0 : createdAt - previousAt;
    turn.lines.push({ lineSeq, text, parts, createdAt, durationMs });
    turn.endedAt = createdAt;
    previousAt = createdAt;
  }
  for (const { turnId, createdAt, outcome } of outcomes) {
    const turn = turnOf({ turnId, createdAt });
    turn.outcomes ??= [];
    turn.outcomes.push(outcome);
  }
  return [...turns.values()].sort((one, other) => firstLineOf(one) - firstLineOf(other));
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
      turns: byTurn(page),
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
    lastLineSeq,
  }: {
    sessionId: string;
    turnId: string;
    after: number;
    lastLineSeq: number;
  },
): z.infer<typeof TranscriptAppendedSchema> => {
  const page = emptyPage(lastLineSeq);
  for (const { line, compacted } of lines) {
    const kept = compact ? compactLine(line, compacted, true) : { lines: [line], outcomes: [] };
    page.lines.push(...kept.lines);
    page.outcomes.push(...kept.outcomes);
  }
  return {
    event: "TranscriptAppended",
    sessionId,
    turnId,
    after,
    page: transcriptPage(page, compact, { sessionState: "Running", lastLineSeq, inFlight: true }, sessionId),
  };
};
