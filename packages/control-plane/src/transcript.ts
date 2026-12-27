import type { R2Bucket } from "@cloudflare/workers-types/index.ts";
import {
  type TranscriptAppendedSchema,
  type TranscriptCursorResultSchema,
  TranscriptLineSchema,
  type TranscriptPageSchema,
  type TranscriptStoredSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import {
  type Compactor,
  type CompactPart,
  compactText,
  type HarnessResult,
  HarnessResultSchema,
  type ReportedCost,
  ReportedCostSchema,
} from "./compact.ts";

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

export type StoredChunk = {
  storageKey: string;
  firstLineSeq: number;
  lastLineSeq: number;
  turnId: string;
  size: number;
};

export type ResultChunk = StoredChunk & { result: HarnessResult | undefined; cost: ReportedCost };

export const resultMetadata = (harnessResult: HarnessResult | null, cost: ReportedCost): Record<string, string> => ({
  ...(harnessResult === null ? {} : { harnessResult }),
  cost: String(cost),
});

const STORED_CHUNK = /^(\d+)-(\d+)-(.+)\.jsonl$/;

const storedChunk = (prefix: string, { key: storageKey, size }: { key: string; size: number }): StoredChunk => {
  const match = STORED_CHUNK.exec(storageKey.slice(prefix.length));
  if (match === null || match[3] === undefined)
    throw new Error(`transcript object ${storageKey} is not named <lastLineSeq>-<firstLineSeq>-<turnId>.jsonl`);
  return { storageKey, lastLineSeq: Number(match[1]), firstLineSeq: Number(match[2]), turnId: match[3], size };
};

export const chunksAfter = async (store: R2Bucket, prefix: string, after: number): Promise<ResultChunk[]> => {
  const chunks: ResultChunk[] = [];
  for (let startAfter = keysEndingAfter(prefix, after); ; ) {
    const listed = await store.list({ prefix, startAfter, include: ["customMetadata"] });
    chunks.push(
      ...listed.objects.map((object) => ({
        ...storedChunk(prefix, object),
        result: HarnessResultSchema.optional().parse(object.customMetadata?.harnessResult),
        cost: ReportedCostSchema.parse(object.customMetadata?.cost ?? "Unknown"),
      })),
    );
    const last = listed.objects.at(-1);
    if (!listed.truncated || last === undefined) return chunks;
    startAfter = last.key;
  }
};

export const firstChunkAfter = async (store: R2Bucket, prefix: string, after: number): Promise<StoredChunk | null> => {
  const listed = await store.list({ prefix, startAfter: keysEndingAfter(prefix, after), limit: 1 });
  const [first] = listed.objects;
  return first === undefined ? null : storedChunk(prefix, first);
};

export const chunksFrom = async (
  store: R2Bucket,
  prefix: string,
  storageKey: string,
  size: number,
): Promise<StoredChunk[]> => {
  const listed = await store.list({ prefix, startAfter: storageKey });
  return [
    storedChunk(prefix, { key: storageKey, size }),
    ...listed.objects.map((object) => storedChunk(prefix, object)),
  ];
};

export const chunksWithin = (chunks: readonly StoredChunk[], budget: number): StoredChunk[] => {
  const within: StoredChunk[] = [];
  let bytes = 0;
  for (const chunk of chunks) {
    if (within.length > 0 && bytes + chunk.size > budget) return within;
    bytes += chunk.size;
    within.push(chunk);
  }
  return within;
};

export const deleteTranscript = async (store: R2Bucket, prefix: string): Promise<void> => {
  for (;;) {
    const listed = await store.list({ prefix });
    if (listed.objects.length > 0) await store.delete(listed.objects.map((object) => object.key));
    if (!listed.truncated) return;
  }
};

export interface Chunk {
  body: Uint8Array;
  lineSeqs: number[];
  offsets: number[];
}

const encodeLine = (line: TranscriptLine): Uint8Array => new TextEncoder().encode(`${JSON.stringify(line)}\n`);

export const encodeChunk = (lines: TranscriptLine[]): Chunk => {
  const encoded = lines.map(encodeLine);
  const offsets = [0];
  for (const bytes of encoded) offsets.push((offsets.at(-1) ?? 0) + bytes.byteLength);
  const body = new Uint8Array(offsets.at(-1) ?? 0);
  encoded.forEach((bytes, index) => {
    body.set(bytes, offsets[index] ?? 0);
  });
  return { body, lineSeqs: lines.map((line) => line.lineSeq), offsets };
};

export interface Range {
  offset: number;
  length: number;
}

export const decodeLines = (text: string): TranscriptLine[] =>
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

export type PageRead = { ok: true; page: Page } | { ok: false; lineSeq: number };

type Compacted = { ok: true; line: PageLine | null } | { ok: false };

export const parsedJson = (text: string): { ok: true; value: unknown } | { ok: false } => {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
};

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
    const parts = parsed.ok ? compact(parsed.value) : [];
    return parts.length === 0 ? [] : [{ turnId, parts }];
  });
  return {
    transcript: endingIn(read.map(({ parts }) => compactText(parts))),
    lastAnswer: lastAnswerIn(read.flatMap((line) => (line.turnId === turnId ? line.parts : []))),
  };
};

export const readEnd = async (
  store: R2Bucket,
  prefix: string,
  compact: Compactor | null,
  { turnId, lastLineSeq }: { turnId: string; lastLineSeq: number },
): Promise<TranscriptEnd> => {
  const chunks = await chunksAfter(store, prefix, Math.max(0, lastLineSeq - END_LINES));
  const newest = chunks.filter((chunk) => chunk.lastLineSeq <= lastLineSeq).toReversed();
  const lines = await Promise.all(
    chunksWithin(newest, END_BYTES).map(async ({ storageKey }) => {
      const object = await store.get(storageKey);
      if (object === null) throw new Error(`transcript chunk ${storageKey} is listed but missing from the store`);
      return decodeLines(await object.text());
    }),
  );
  return endOf(lines.toReversed().flat(), compact, turnId);
};

const PARTS_PER_LINE = 1000;

const compactLine = (line: TranscriptLine, parts: CompactPart[], withParts: boolean): PageLine | null => {
  if (parts.length === 0) return null;
  const kept = { ...line, text: compactText(parts) };
  return withParts && parts.length <= PARTS_PER_LINE ? { ...kept, parts } : kept;
};

const compacted = (compact: Compactor, line: TranscriptLine, withParts: boolean): Compacted => {
  const parsed = parsedJson(line.text);
  if (!parsed.ok) return parsed;
  return { ok: true, line: compactLine(line, compact(parsed.value), withParts) };
};

export const pageOf = (
  page: Page,
  read: TranscriptLine[],
  compact: Compactor | null,
  limit: number | null,
  maxBytes: number,
  withParts = true,
): PageRead => {
  const encoder = new TextEncoder();
  const bytesOf = (line: PageLine): number => {
    if (compact === null) return encodeLine(line).byteLength;
    return encoder.encode(line.text).byteLength;
  };
  const lines = [...page.lines];
  let { bytes, cursor } = page;
  const done = (full: boolean): PageRead => ({ ok: true, page: { lines, cursor, bytes, full } });
  for (const line of read) {
    const kept = compact === null ? { ok: true as const, line } : compacted(compact, line, withParts);
    if (!kept.ok) return { ok: false, lineSeq: line.lineSeq };
    if (kept.line !== null) {
      const size = bytesOf(kept.line);
      if (lines.length > 0 && bytes + size > maxBytes) return done(true);
      bytes += size;
      lines.push(kept.line);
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

export type ReadLine = { line: TranscriptLine; parts: CompactPart[] | null };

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
): z.infer<typeof TranscriptAppendedSchema> | z.infer<typeof TranscriptStoredSchema> => {
  const page = emptyPage(lastLineSeq);
  for (const { line, parts } of lines) {
    if (compact && parts === null) return { event: "TranscriptStored", sessionId, turnId, cursor: lastLineSeq };
    const kept = compact && parts !== null ? compactLine(line, parts, true) : line;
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
