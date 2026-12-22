import type { R2Bucket, R2Conditional, SqlStorage } from "@cloudflare/workers-types/index.ts";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { sha256Hex } from "./crypto.ts";
import { durableDb } from "./db/client.ts";
import { sealBytes, unsealBytes } from "./envelope.ts";

const ROWS_PER_PAGE = 100;
const CHARS_PER_PART = 4_000_000;
const MARKER_PREFIX = "__recovery/";

export const RecoveryConfigSchema = z
  .object({ tenants: z.array(z.uuid()), rehearsalTenants: z.array(z.uuid()) })
  .strict();
export type RecoveryConfig = z.infer<typeof RecoveryConfigSchema>;

export const recoveryConfig = (raw: unknown): RecoveryConfig =>
  raw === undefined ? { tenants: [], rehearsalTenants: [] } : RecoveryConfigSchema.parse(raw);

export const recoveryEnabled = (config: RecoveryConfig, tenantId: string): boolean =>
  config.tenants.includes(tenantId) || config.rehearsalTenants.includes(tenantId);

export const RecoveryFaultSchema = z.enum(["None", "CrashAfterRollback", "SkipRollForward"]);
export type RecoveryFault = z.infer<typeof RecoveryFaultSchema>;

const tenantId = z.uuid();
const at = z.iso.datetime();
const runId = z.string().regex(/^run-\d{8}T\d{6}Z$/);

export const PITR_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export const RecoveryRequestSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("Preflight"), tenantId, at }).strict(),
  z.object({ mode: z.literal("Run"), tenantId, at, fault: RecoveryFaultSchema }).strict(),
  z.object({ mode: z.literal("Status"), tenantId }).strict(),
  z.object({ mode: z.literal("RollForward"), tenantId, runId }).strict(),
  z.object({ mode: z.literal("Read"), tenantId, at, runId, part: z.string() }).strict(),
  z.object({ mode: z.literal("RehearsalSeed"), tenantId, rows: z.int().min(1).max(5000) }).strict(),
  z.object({ mode: z.literal("RehearsalDrop"), tenantId }).strict(),
]);
export type RecoveryRequest = z.infer<typeof RecoveryRequestSchema>;

export interface RecoveryStorage {
  sql: SqlStorage;
  transactionSync<T>(closure: () => T): T;
  getCurrentBookmark(): Promise<string>;
  getBookmarkForTime(timestamp: Date): Promise<string>;
  onNextSessionRestoreBookmark(bookmark: string): Promise<string>;
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T>(): Promise<Map<string, T>>;
}

export type RecoveryBucket = Pick<R2Bucket, "put" | "get" | "list" | "delete">;

export type TableDigest = { name: string; rows: number; sha256: string };
export type Digest = { schemaSha256: string; tables: TableDigest[]; kvEntries: number; kvSha256: string };

export type StartedRun = {
  runId: string;
  tenantId: string;
  at: string;
  fault: RecoveryFault;
  savedBookmark: string;
  restoreBookmark: string;
  startedAt: string;
  before: Digest;
};

export type ExportedRun = { rows: Record<string, number>; parts: string[]; exportedAt: string };
export type FinishedRun = {
  finishedAt: string;
  bookmark: string;
  after: Digest;
  identical: boolean;
};

export type RunPhase =
  | { phase: "Started"; started: StartedRun }
  | { phase: "Exported"; started: StartedRun; exported: ExportedRun }
  | { phase: "Finished"; started: StartedRun; exported: ExportedRun; finished: FinishedRun }
  | { phase: "Incomplete"; started: StartedRun; finished: FinishedRun };

const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const encoded = (value: unknown): unknown => {
  if (value instanceof ArrayBuffer) return { hex: hexOf(new Uint8Array(value)) };
  if (value instanceof Uint8Array) return { hex: hexOf(value) };
  return value;
};

type Db = ReturnType<typeof durableDb<Record<string, never>>>;
const rawDb = (storage: RecoveryStorage): Db => durableDb(storage, {});

const USER_OBJECTS = sql`name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`;

const userTables = (db: Db): string[] =>
  db
    .all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND ${USER_OBJECTS} ORDER BY name`)
    .map((row) => row.name);

const keyOf = (db: Db, name: string): SQL => {
  const primaryKey = db.all<{ name: string }>(
    sql`SELECT info.name FROM pragma_table_list(${name}) AS list JOIN pragma_table_info(${name}) AS info WHERE list.wr = 1 AND info.pk > 0 ORDER BY info.pk`,
  );
  const columns = primaryKey.length === 0 ? [{ name: "rowid" }] : primaryKey;
  return sql.join(
    columns.map((column) => sql.identifier(column.name)),
    sql`, `,
  );
};

function* tableRows(db: Db, name: string): Generator<Record<string, unknown>> {
  const key = keyOf(db, name);
  let after = sql`true`;
  for (;;) {
    const page = db.all<Record<string, unknown> & { __key: string }>(
      sql`SELECT json_array(${key}) AS __key, * FROM ${sql.identifier(name)} WHERE ${after} ORDER BY ${key} LIMIT ${ROWS_PER_PAGE}`,
    );
    for (const { __key, ...row } of page) yield row;
    const last = page.at(-1);
    if (last === undefined) return;
    const values = (JSON.parse(last.__key) as (string | number)[]).map((value) => sql`${value}`);
    after = sql`(${key}) > (${sql.join(values, sql`, `)})`;
  }
}

function* tableParts(db: Db, name: string): Generator<{ rows: number; text: string }> {
  let part = { rows: 0, text: "" };
  for (const row of tableRows(db, name)) {
    part.rows += 1;
    part.text += `${JSON.stringify(row, (_column, value: unknown) => encoded(value))}\n`;
    if (part.text.length < CHARS_PER_PART) continue;
    yield part;
    part = { rows: 0, text: "" };
  }
  if (part.rows > 0) yield part;
}

const tableDigest = async (db: Db, name: string): Promise<TableDigest> => {
  const parts: string[] = [];
  let rows = 0;
  for (const part of tableParts(db, name)) {
    parts.push(await sha256Hex(part.text));
    rows += part.rows;
  }
  return { name, rows, sha256: await sha256Hex(parts.join("\n")) };
};

export const digestStorage = async (storage: RecoveryStorage): Promise<Digest> => {
  const db = rawDb(storage);
  const schema = db.all<{ type: string; name: string; sql: string | null }>(
    sql`SELECT type, name, sql FROM sqlite_master WHERE ${USER_OBJECTS} ORDER BY type, name`,
  );
  const tables: TableDigest[] = [];
  for (const name of userTables(db)) tables.push(await tableDigest(db, name));
  const kv = [...(await storage.list<unknown>())]
    .filter(([key]) => !key.startsWith(MARKER_PREFIX))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    schemaSha256: await sha256Hex(JSON.stringify(schema)),
    tables,
    kvEntries: kv.length,
    kvSha256: await sha256Hex(JSON.stringify(kv.map(([key, value]) => [key, encoded(value)]))),
  };
};

export const sameDigest = (a: Digest, b: Digest): boolean => JSON.stringify(a) === JSON.stringify(b);

const day = (iso: string): string => iso.slice(0, 10);
const runIdAt = (now: Date): string =>
  `run-${now
    .toISOString()
    .replaceAll(/[-:]/g, "")
    .replace(/\.\d{3}/, "")}`;

export const recoveryPrefix = (tenant: string): string => `recovery/${tenant}/`;
const runPrefix = (started: Pick<StartedRun, "tenantId" | "at" | "runId">): string =>
  `${recoveryPrefix(started.tenantId)}${day(started.at)}/${started.runId}/`;

const NEW_KEY_ONLY = (): R2Conditional => ({ etagDoesNotMatch: "*" });

const putNew = async (bucket: RecoveryBucket, key: string, body: string): Promise<void> => {
  const written = await bucket.put(key, body, { onlyIf: NEW_KEY_ONLY() });
  if (written === null) throw new Error(`recovery refused to overwrite ${key}; it already exists`);
};

const readJson = async <T>(bucket: RecoveryBucket, key: string): Promise<T | null> => {
  const object = await bucket.get(key);
  if (object === null) return null;
  return (await object.json()) as T;
};

const listKeys = async (bucket: RecoveryBucket, prefix: string): Promise<string[]> => {
  const keys: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await bucket.list(cursor === undefined ? { prefix } : { prefix, cursor });
    keys.push(...page.objects.map((object) => object.key));
    if (!page.truncated) return keys;
    cursor = page.cursor;
  }
};

export const readRuns = async (bucket: RecoveryBucket, tenant: string): Promise<RunPhase[]> => {
  const starts = (await listKeys(bucket, recoveryPrefix(tenant))).filter((key) => key.endsWith("/started.json")).sort();
  const runs: RunPhase[] = [];
  for (const key of starts) {
    const prefix = key.slice(0, -"started.json".length);
    const started = await readJson<StartedRun>(bucket, key);
    if (started === null) throw new Error(`recovery run record ${key} vanished while it was read`);
    const exported = await readJson<ExportedRun>(bucket, `${prefix}exported.json`);
    const finished = await readJson<FinishedRun>(bucket, `${prefix}finished.json`);
    if (finished !== null && exported !== null) runs.push({ phase: "Finished", started, exported, finished });
    else if (finished !== null) runs.push({ phase: "Incomplete", started, finished });
    else if (exported !== null) runs.push({ phase: "Exported", started, exported });
    else runs.push({ phase: "Started", started });
  }
  return runs;
};

export type ActiveRun = { started: StartedRun };

const ACTIVE_KEY = (tenant: string): string => `${recoveryPrefix(tenant)}active.json`;

const readActive = async (bucket: RecoveryBucket, tenant: string): Promise<ActiveRun | null> =>
  readJson<ActiveRun>(bucket, ACTIVE_KEY(tenant));

export type Preflight = {
  tenantId: string;
  at: string;
  bookmarkForTime: string;
  currentBookmark: string;
  probeKey: string;
  digest: Digest;
  runs: RunPhase[];
};

export const preflight = async (
  storage: RecoveryStorage,
  bucket: RecoveryBucket,
  tenant: string,
  atIso: string,
  now: Date,
): Promise<Preflight> => {
  const bookmarkForTime = await storage.getBookmarkForTime(new Date(atIso));
  const currentBookmark = await storage.getCurrentBookmark();
  const digest = await digestStorage(storage);
  const probeKey = `${recoveryPrefix(tenant)}${day(atIso)}/preflight-${runIdAt(now).slice(4)}.json`;
  await putNew(bucket, probeKey, JSON.stringify({ tenantId: tenant, at: atIso, bookmarkForTime, currentBookmark }));
  return {
    tenantId: tenant,
    at: atIso,
    bookmarkForTime,
    currentBookmark,
    probeKey,
    digest,
    runs: await readRuns(bucket, tenant),
  };
};

export type StartOutcome = { ok: true; started: StartedRun } | { ok: false; refusal: string };

export const startRun = async (
  storage: RecoveryStorage,
  bucket: RecoveryBucket,
  tenant: string,
  atIso: string,
  fault: RecoveryFault,
  now: Date,
): Promise<StartOutcome> => {
  const active = await readActive(bucket, tenant);
  if (active !== null) {
    throw new Error(`recovery run ${active.started.runId} is unfinished; read it with mode Status`);
  }
  const at = new Date(atIso);
  const atMs = at.getTime();
  if (Number.isNaN(atMs) || atMs > now.getTime() || now.getTime() - atMs > PITR_WINDOW_MS) {
    return {
      ok: false,
      refusal: `${atIso} is outside the point-in-time recovery window of the last 30 days`,
    };
  }
  const restoreBookmark = await storage.getBookmarkForTime(at);
  const before = await digestStorage(storage);
  const runId = runIdAt(now);
  await storage.put(`${MARKER_PREFIX}${runId}`, runId);
  const savedBookmark = await storage.getCurrentBookmark();
  const started: StartedRun = {
    runId,
    tenantId: tenant,
    at: atIso,
    fault,
    savedBookmark,
    restoreBookmark,
    startedAt: now.toISOString(),
    before,
  };
  await putNew(bucket, `${runPrefix(started)}started.json`, JSON.stringify(started));
  await bucket.put(ACTIVE_KEY(tenant), JSON.stringify({ started } satisfies ActiveRun));
  await storage.onNextSessionRestoreBookmark(restoreBookmark);
  return { ok: true, started };
};

export const exportRun = async (
  storage: RecoveryStorage,
  bucket: RecoveryBucket,
  started: StartedRun,
  dataKey: CryptoKey,
): Promise<void> => {
  const db = rawDb(storage);
  const rows: Record<string, number> = {};
  const parts: string[] = [];
  for (const table of userTables(db)) {
    rows[table] = 0;
    let number = 0;
    for (const part of tableParts(db, table)) {
      number += 1;
      const key = `${runPrefix(started)}${table}-${String(number).padStart(4, "0")}.jsonl.sealed`;
      await bucket.put(key, await sealBytes(dataKey, part.text, key));
      parts.push(key);
      rows[table] += part.rows;
    }
  }
  const exported: ExportedRun = { rows, parts, exportedAt: new Date().toISOString() };
  await bucket.put(`${runPrefix(started)}exported.json`, JSON.stringify(exported));
};

export type ReadOutcome = { ok: true; rows: string } | { ok: false; refusal: string };

export const readPart = async (
  bucket: RecoveryBucket,
  run: Pick<StartedRun, "tenantId" | "at" | "runId">,
  part: string,
  dataKey: CryptoKey,
): Promise<ReadOutcome> => {
  const exported = await readJson<ExportedRun>(bucket, `${runPrefix(run)}exported.json`);
  const finished = await readJson<FinishedRun>(bucket, `${runPrefix(run)}finished.json`);
  if (exported === null || finished === null)
    return { ok: false, refusal: `recovery run ${run.runId} to ${run.at} has no complete export` };
  const object = exported.parts.includes(part) ? await bucket.get(part) : null;
  if (object === null) return { ok: false, refusal: `recovery run ${run.runId} holds no part ${part}` };
  const sealed = new Uint8Array(await object.arrayBuffer());
  return { ok: true, rows: await unsealBytes(dataKey, sealed, part, "start a new recovery run") };
};

export type Boot =
  | { kind: "NoRun" }
  | { kind: "Finished"; run: StartedRun }
  | { kind: "RestartIntoSaved"; run: StartedRun }
  | { kind: "HeldAtRestore"; run: StartedRun }
  | { kind: "ExportAtRestore"; run: StartedRun };

export const recoveryBoot = async (storage: RecoveryStorage, bucket: RecoveryBucket, tenant: string): Promise<Boot> => {
  const active = await readActive(bucket, tenant);
  if (active === null) return { kind: "NoRun" };
  const started = active.started;
  const marker = `${MARKER_PREFIX}${started.runId}`;
  const finishedKey = `${runPrefix(started)}finished.json`;
  if ((await readJson<FinishedRun>(bucket, finishedKey)) !== null) return { kind: "Finished", run: started };
  if ((await storage.get<string>(marker)) !== undefined) {
    const after = await digestStorage(storage);
    const finished: FinishedRun = {
      finishedAt: new Date().toISOString(),
      bookmark: await storage.getCurrentBookmark(),
      after,
      identical: sameDigest(started.before, after),
    };
    await putNew(bucket, finishedKey, JSON.stringify(finished));
    return { kind: "Finished", run: started };
  }
  if (started.fault === "SkipRollForward") return { kind: "HeldAtRestore", run: started };
  await storage.onNextSessionRestoreBookmark(started.savedBookmark);
  if (started.fault === "CrashAfterRollback") return { kind: "RestartIntoSaved", run: started };
  return { kind: "ExportAtRestore", run: started };
};

export const closeRun = async (
  storage: RecoveryStorage,
  bucket: RecoveryBucket,
  { tenantId, runId }: StartedRun,
): Promise<void> => {
  await storage.delete(`${MARKER_PREFIX}${runId}`);
  await bucket.delete(ACTIVE_KEY(tenantId));
};

export const rollForward = async (storage: RecoveryStorage, bucket: RecoveryBucket, tenant: string, runId: string) => {
  const active = await readActive(bucket, tenant);
  if (active === null || active.started.runId !== runId) {
    throw new Error(`recovery run ${runId} is not the unfinished run of tenant ${tenant}; read runs with mode Status`);
  }
  await storage.onNextSessionRestoreBookmark(active.started.savedBookmark);
  return active.started;
};

export const seedRehearsal = (storage: RecoveryStorage, rows: number, now: number): Record<string, number> => {
  const db = rawDb(storage);
  db.run(
    sql`CREATE TABLE transcript_pending (session_id TEXT NOT NULL, line_seq INTEGER NOT NULL, turn_id TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (session_id, line_seq))`,
  );
  db.run(
    sql`CREATE TABLE transcript_chunks (session_id TEXT NOT NULL, first_line_seq INTEGER NOT NULL, last_line_seq INTEGER NOT NULL, turn_id TEXT NOT NULL, storage_key TEXT NOT NULL, line_seqs TEXT NOT NULL, offsets TEXT NOT NULL, PRIMARY KEY (session_id, first_line_seq))`,
  );
  for (let seq = 0; seq < rows; seq += 1) {
    db.run(
      sql`INSERT INTO transcript_pending (session_id, line_seq, turn_id, text, created_at) VALUES (${"rehearsal"}, ${seq}, ${"turn-1"}, ${`line ${seq}`}, ${now})`,
    );
    db.run(
      sql`INSERT INTO transcript_chunks (session_id, first_line_seq, last_line_seq, turn_id, storage_key, line_seqs, offsets) VALUES (${"rehearsal"}, ${seq * 64}, ${seq * 64 + 63}, ${"turn-1"}, ${`rehearsal/chunk-${seq}`}, ${"[]"}, ${"[]"})`,
    );
  }
  return { transcript_pending: rows, transcript_chunks: rows };
};

export const dropRehearsal = (storage: RecoveryStorage): void => {
  const db = rawDb(storage);
  db.run(sql`DROP TABLE transcript_pending`);
  db.run(sql`DROP TABLE transcript_chunks`);
};
