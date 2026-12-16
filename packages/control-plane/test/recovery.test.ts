import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  digestStorage,
  dropRehearsal,
  type RecoveryFault,
  type RecoveryStorage,
  readRuns,
  recoveryBoot,
  rollForward,
  seedRehearsal,
  startRun,
} from "../src/recovery.ts";
import { migratedDatabase, R2Bucket, SqlStorage } from "./scenarios/harness/runtime.ts";

const TENANT = "13648761-0cbe-413a-9edf-989c480ef4dd";
const AT = "2026-11-21T23:50:00.000Z";

class PitrStorage {
  readonly sql: SqlStorage;
  private readonly db: DatabaseSync;
  private readonly directory: string;
  private readonly times: Map<string, string>;
  private restoring: string | null = null;

  constructor(db: DatabaseSync, directory: string, times: Map<string, string>) {
    this.db = db;
    this.sql = new SqlStorage(db);
    this.directory = directory;
    this.times = times;
    db.exec("CREATE TABLE IF NOT EXISTS _cf_KV (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  }

  transactionSync<T>(run: () => T): T {
    return this.sql.inTransaction(run);
  }

  async getCurrentBookmark(): Promise<string> {
    const file = join(this.directory, `bookmark-${this.times.size}-${Math.random().toString(16).slice(2)}.db`);
    this.db.exec(`VACUUM INTO '${file}'`);
    return file;
  }

  async mark(at: string): Promise<void> {
    this.times.set(at, await this.getCurrentBookmark());
  }

  async getBookmarkForTime(timestamp: Date): Promise<string> {
    const bookmark = this.times.get(timestamp.toISOString());
    if (bookmark === undefined) throw new Error(`no bookmark at ${timestamp.toISOString()}`);
    return bookmark;
  }

  async onNextSessionRestoreBookmark(bookmark: string): Promise<string> {
    this.restoring = bookmark;
    return this.getCurrentBookmark();
  }

  restart(): PitrStorage {
    if (this.restoring === null) return new PitrStorage(this.db, this.directory, this.times);
    const file = join(this.directory, `session-${Math.random().toString(16).slice(2)}.db`);
    copyFileSync(this.restoring, file);
    return new PitrStorage(new DatabaseSync(file), this.directory, this.times);
  }

  async get<T>(key: string): Promise<T | undefined> {
    const row = this.db.prepare("SELECT value FROM _cf_KV WHERE key = ?").get(key);
    return row === undefined ? undefined : (JSON.parse(String(row.value)) as T);
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.db.prepare("INSERT OR REPLACE INTO _cf_KV (key, value) VALUES (?, ?)").run(key, JSON.stringify(value));
  }

  async delete(key: string): Promise<boolean> {
    return this.db.prepare("DELETE FROM _cf_KV WHERE key = ?").run(key).changes > 0;
  }

  async list<T>(): Promise<Map<string, T>> {
    const rows = this.db.prepare("SELECT key, value FROM _cf_KV ORDER BY key").all();
    return new Map(rows.map((row) => [String(row.key), JSON.parse(String(row.value)) as T]));
  }
}

const storageOf = (pitr: PitrStorage): RecoveryStorage => pitr as never;

const rehearsed = async (): Promise<{ pitr: PitrStorage; bucket: R2Bucket }> => {
  const pitr = new PitrStorage(
    migratedDatabase(new URL("../migrations/tenant/", import.meta.url)),
    mkdtempSync(join(tmpdir(), "recovery-")),
    new Map(),
  );
  seedRehearsal(storageOf(pitr), 3, 1);
  await pitr.mark(AT);
  dropRehearsal(storageOf(pitr));
  await pitr.put("usage", { rows: 7 });
  return { pitr, bucket: new R2Bucket() };
};

const exportedLines = async (bucket: R2Bucket, table: string): Promise<string[]> => {
  const [key] = bucket
    .copy()
    .map(([name]) => name)
    .filter((name) => name.endsWith(`/${table}-0001.jsonl`));
  assert.ok(key, `no export part for ${table}`);
  const body = await bucket.get(key);
  assert.ok(body);
  return (await body.text()).split("\n").filter((line) => line !== "");
};

const run = async (fault: RecoveryFault) => {
  const { pitr, bucket } = await rehearsed();
  const before = await digestStorage(storageOf(pitr));
  const started = await startRun(
    storageOf(pitr),
    bucket as never,
    TENANT,
    AT,
    fault,
    new Date(Date.UTC(2026, 11, 22, 1)),
  );
  const restored = pitr.restart();
  return { before, bucket, started, restored };
};

test("a recovery run exports the dropped tables and ends at the saved bookmark", async () => {
  const { before, bucket, started, restored } = await run("None");

  const rolledBack = await recoveryBoot(storageOf(restored), bucket as never, TENANT);
  assert.equal(rolledBack.kind, "RestartIntoSaved");
  const forward = restored.restart();
  const finished = await recoveryBoot(storageOf(forward), bucket as never, TENANT);

  assert.equal(finished.kind, "Finished");
  assert.deepEqual(await digestStorage(storageOf(forward)), before);
  assert.deepEqual(await forward.get("usage"), { rows: 7 });
  assert.equal((await exportedLines(bucket, "transcript_pending")).length, 3);
  assert.equal((await exportedLines(bucket, "transcript_chunks")).length, 3);
  const [phase] = await readRuns(bucket as never, TENANT);
  assert.equal(phase?.phase, "Finished");
  assert.equal(phase?.phase === "Finished" && phase.finished.identical && phase.finished.exported, true);
  assert.ok(started.savedBookmark !== started.restoreBookmark);
  assert.equal((await recoveryBoot(storageOf(forward.restart()), bucket as never, TENANT)).kind, "NoRun");
});

test("a crash right after the rollback still ends at the saved bookmark", async () => {
  const { before, bucket, restored } = await run("CrashAfterRollback");

  assert.equal((await recoveryBoot(storageOf(restored), bucket as never, TENANT)).kind, "RestartIntoSaved");
  const forward = restored.restart();
  assert.equal((await recoveryBoot(storageOf(forward), bucket as never, TENANT)).kind, "Finished");

  assert.deepEqual(await digestStorage(storageOf(forward)), before);
  const [phase] = await readRuns(bucket as never, TENANT);
  assert.equal(phase?.phase === "Finished" && phase.finished.identical && !phase.finished.exported, true);
});

test("a run held at the restore point rolls forward on request", async () => {
  const { before, bucket, started, restored } = await run("SkipRollForward");

  assert.equal((await recoveryBoot(storageOf(restored), bucket as never, TENANT)).kind, "HeldAtRestore");
  assert.equal((await recoveryBoot(storageOf(restored.restart()), bucket as never, TENANT)).kind, "HeldAtRestore");
  await rollForward(storageOf(restored), bucket as never, TENANT, started.runId);
  const forward = restored.restart();
  assert.equal((await recoveryBoot(storageOf(forward), bucket as never, TENANT)).kind, "Finished");

  assert.deepEqual(await digestStorage(storageOf(forward)), before);
});
