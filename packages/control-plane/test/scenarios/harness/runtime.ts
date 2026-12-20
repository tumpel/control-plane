import { createHash, timingSafeEqual } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { mock } from "node:test";
import { newId } from "../../../src/id.ts";

type Row = Record<string, unknown>;

Object.defineProperty(crypto.subtle, "timingSafeEqual", {
  value: (left: ArrayBufferView | ArrayBuffer, right: ArrayBufferView | ArrayBuffer): boolean =>
    timingSafeEqual(
      ArrayBuffer.isView(left) ? new Uint8Array(left.buffer, left.byteOffset, left.byteLength) : new Uint8Array(left),
      ArrayBuffer.isView(right)
        ? new Uint8Array(right.buffer, right.byteOffset, right.byteLength)
        : new Uint8Array(right),
    ),
  configurable: true,
});

class Cursor {
  private readonly rows: Row[];
  private readonly values: unknown[][];
  readonly rowsWritten: number;
  readonly changed: number;
  readonly rowsReadUnmeasured = 0;

  constructor(names: string[], values: unknown[][], rowsWritten: number, changed: number) {
    this.values = values;
    this.rows = values.map((row) => Object.fromEntries(names.map((name, index) => [name, row[index]])));
    this.rowsWritten = rowsWritten;
    this.changed = changed;
  }

  get rowsRead(): number {
    return this.rowsReadUnmeasured;
  }

  toArray(): Row[] {
    return this.rows;
  }

  one(): Row {
    const [row] = this.rows;
    if (row === undefined || this.rows.length > 1) throw new Error(`expected one row, got ${this.rows.length}`);
    return row;
  }

  raw(): { toArray(): unknown[][] } {
    return { toArray: () => this.values };
  }

  next(): IteratorResult<Row> {
    const [value] = this.rows;
    return value === undefined ? { done: true, value: undefined } : { done: false, value };
  }

  [Symbol.iterator](): Iterator<Row> {
    return this.rows[Symbol.iterator]();
  }
}

const statements = (query: string): number => query.trim().replace(/;$/, "").split(";").length;

const bindable = (value: unknown): SQLInputValue => {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return value as SQLInputValue;
};

const INDEX_ROOTS =
  "SELECT rootpage FROM sqlite_master WHERE type = 'index' AND rootpage NOT IN (SELECT rootpage FROM sqlite_master WHERE type = 'table')";

const INDEX_WRITES = new Set(["IdxInsert", "IdxDelete", "Delete"]);

export class SqlStorage {
  private savepoint = 0;
  readonly db: DatabaseSync;
  rowsWritten = 0;
  private readonly opened = new Map<string, number>();
  private readonly prepared = new Map<string, StatementSync>();
  private readonly totalChanges: StatementSync;
  private readonly schemaVersion: StatementSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.totalChanges = db.prepare("SELECT total_changes() AS written");
    this.schemaVersion = db.prepare("PRAGMA schema_version");
  }

  exec(query: string, ...params: unknown[]): Cursor {
    const several = params.length === 0 && statements(query) > 1;
    if (several) {
      const { written, changed } = this.measure(query, true, () => this.db.exec(query));
      return new Cursor([], [], written, changed);
    }
    const statement = this.statement(query);
    const { rows, written, changed } = this.measure(query, false, () => this.arrays(statement, params));
    return new Cursor(
      statement.columns().map(({ name }) => name),
      rows,
      written,
      changed,
    );
  }

  raw(query: string, ...params: unknown[]): unknown[][] {
    return this.measure(query, false, () => this.arrays(this.statement(query), params)).rows;
  }

  private arrays(statement: StatementSync, params: unknown[]): unknown[][] {
    return statement.all(...params.map(bindable)) as unknown as unknown[][];
  }

  private measure<Rows>(
    query: string,
    several: boolean,
    read: () => Rows,
  ): { rows: Rows; written: number; changed: number } {
    const before = this.changed();
    const rows = read();
    const changed = this.changed() - before;
    const written = changed === 0 || several ? changed : changed + this.indexWrites(query);
    this.rowsWritten += written;
    return { rows, written, changed };
  }

  private statement(query: string): StatementSync {
    const known = this.prepared.get(query);
    if (known !== undefined) return known;
    const statement = this.db.prepare(query);
    statement.setReturnArrays(true);
    this.prepared.set(query, statement);
    return statement;
  }

  private changed(): number {
    const { written } = this.totalChanges.get() as { written: number };
    return written;
  }

  private indexWrites(query: string): number {
    const { schema_version: version } = this.schemaVersion.get() as { schema_version: number };
    const key = `${version}\n${query}`;
    const known = this.opened.get(key);
    if (known !== undefined) return known;
    const indexes = new Set(
      this.db
        .prepare(INDEX_ROOTS)
        .all()
        .map(({ rootpage }) => Number(rootpage)),
    );
    const program = this.db.prepare(`EXPLAIN ${query}`).all();
    const roots = new Map(
      program
        .filter(({ opcode, p2 }) => opcode === "OpenWrite" && indexes.has(Number(p2)))
        .map(({ p1, p2 }) => [Number(p1), Number(p2)]),
    );
    const writes = new Set(
      program
        .filter(({ opcode, p1 }) => INDEX_WRITES.has(String(opcode)) && roots.has(Number(p1)))
        .map(({ p1 }) => roots.get(Number(p1))),
    ).size;
    this.opened.set(key, writes);
    return writes;
  }

  inTransaction<T>(run: () => T): T {
    this.savepoint += 1;
    const name = `sp${this.savepoint}`;
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      const result = run();
      this.db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      this.db.exec(`ROLLBACK TO ${name}`);
      this.db.exec(`RELEASE ${name}`);
      throw error;
    } finally {
      this.savepoint -= 1;
    }
  }
}

export class AbortError extends Error {}

export class Storage {
  sql: SqlStorage;
  private values: Map<string, unknown>;
  alarmAt: number | null;
  private bookmarkDir: string | null = null;
  private readonly bookmarks = new Map<string, { file: string; kv: [string, unknown][] }>();
  private readonly pitrTimes = new Map<string, string>();
  private pendingRestore: string | null = null;

  constructor(db: DatabaseSync = new DatabaseSync(":memory:")) {
    this.sql = new SqlStorage(db);
    this.values = new Map();
    this.alarmAt = null;
  }

  private dir(): string {
    this.bookmarkDir ??= mkdtempSync(join(tmpdir(), "do-storage-"));
    return this.bookmarkDir;
  }

  async getCurrentBookmark(): Promise<string> {
    const id = `bookmark-${newId()}`;
    const file = join(this.dir(), `${id}.db`);
    this.sql.db.exec(`VACUUM INTO '${file}'`);
    this.bookmarks.set(id, { file, kv: [...this.values.entries()] });
    return id;
  }

  async notePitrTime(at: string): Promise<void> {
    this.pitrTimes.set(new Date(at).toISOString(), await this.getCurrentBookmark());
  }

  async getBookmarkForTime(timestamp: Date): Promise<string> {
    const bookmark = this.pitrTimes.get(timestamp.toISOString());
    if (bookmark === undefined) throw new Error(`no bookmark at ${timestamp.toISOString()}`);
    return bookmark;
  }

  async onNextSessionRestoreBookmark(bookmark: string): Promise<string> {
    this.pendingRestore = bookmark;
    return this.getCurrentBookmark();
  }

  applyScheduledRestore(): void {
    const pending = this.pendingRestore;
    if (pending === null) return;
    this.pendingRestore = null;
    const saved = this.bookmarks.get(pending);
    if (saved === undefined) throw new Error(`restore bookmark ${pending} is unknown`);
    const file = join(this.dir(), `session-${newId()}.db`);
    copyFileSync(saved.file, file);
    this.sql = new SqlStorage(new DatabaseSync(file));
    this.values = new Map(saved.kv.map(([key, value]) => [key, structuredClone(value)]));
  }

  async getAlarm(): Promise<number | null> {
    return this.alarmAt;
  }

  async setAlarm(at: number | Date): Promise<void> {
    this.alarmAt = typeof at === "number" ? at : at.getTime();
  }

  async deleteAlarm(): Promise<void> {
    this.alarmAt = null;
  }

  transactionSync<T>(run: () => T): T {
    return this.sql.inTransaction(run);
  }

  sync(): Promise<void> {
    return Promise.resolve();
  }

  async transaction<T>(run: (transaction: Storage) => Promise<T>): Promise<T> {
    return run(this);
  }

  async get<T>(key: string): Promise<T | undefined>;
  async get<T>(keys: string[]): Promise<Map<string, T>>;
  async get<T>(keys: string | string[]): Promise<T | undefined | Map<string, T>> {
    if (typeof keys !== "string") {
      return new Map(
        keys.flatMap((key): [string, T][] => {
          const value = this.values.get(key);
          return value === undefined ? [] : [[key, structuredClone(value) as T]];
        }),
      );
    }
    const value = this.values.get(keys);
    return value === undefined ? undefined : (structuredClone(value) as T);
  }

  async put(key: string | Record<string, unknown>, value?: unknown): Promise<void> {
    const entries = typeof key === "string" ? [[key, value] as const] : Object.entries(key);
    for (const [name, held] of entries) this.values.set(name, structuredClone(held));
  }

  async delete(keys: string | string[]): Promise<boolean | number> {
    if (typeof keys === "string") return this.values.delete(keys);
    return keys.filter((key) => this.values.delete(key)).length;
  }

  async deleteAll(): Promise<void> {
    this.values.clear();
  }

  async list<T>(): Promise<Map<string, T>> {
    return new Map([...this.values.entries()].map(([key, value]) => [key, structuredClone(value) as T]));
  }
}

export const flight = {
  held: new Set<object>(),
  faults: [] as unknown[],
  get pending(): number {
    return this.held.size;
  },
  hold(): () => void {
    const token = {};
    const held = this.held;
    held.add(token);
    return () => {
      held.delete(token);
    };
  },
  reset(): void {
    this.held = new Set();
    this.faults = [];
  },
};

class Direction {
  private readonly held: (() => void)[] = [];
  private dropped = false;

  sent(): void {
    if (this.dropped) return;
    this.held.push(flight.hold());
  }

  arrived(): void {
    this.held.shift()?.();
  }

  drop(): void {
    this.dropped = true;
    for (const release of this.held.splice(0)) release();
  }
}

export class Link {
  readonly toServer = new Direction();
  readonly toClient = new Direction();
}

export type Wire = {
  send(data: string | Buffer): void;
  close(code: number, reason: string): void;
  terminate(): void;
};

type SocketHandler = {
  webSocketMessage?(socket: ServerSocket, message: string | ArrayBuffer): unknown;
  webSocketClose?(socket: ServerSocket, code: number, reason: string, wasClean: boolean): unknown;
};

const fault = (error: unknown): void => {
  flight.faults.push(error);
  console.error(error);
};

export class ServerSocket {
  readyState = 1;
  readonly link = new Link();
  ctx: DurableObjectState | null = null;
  private attachment: unknown = null;
  private wire: Wire | null = null;
  private severed = false;
  private readonly queued: ((wire: Wire) => void)[] = [];
  private readonly receiving = new Set<Promise<void>>();

  accept(): void {
    this.ctx = null;
  }

  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }

  deserializeAttachment(): unknown {
    return structuredClone(this.attachment);
  }

  send(data: string | ArrayBuffer): void {
    if (this.severed) return;
    if (this.readyState !== 1) throw new TypeError("Can't call WebSocket send() after close().");
    this.link.toClient.sent();
    const bytes = typeof data === "string" ? data : Buffer.from(data);
    this.through((wire) => wire.send(bytes));
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    this.link.toClient.sent();
    this.through((wire) => wire.close(code, reason));
  }

  bind(wire: Wire): void {
    this.wire = wire;
    if (this.severed) {
      wire.terminate();
      return;
    }
    for (const act of this.queued.splice(0)) act(wire);
  }

  sever(): void {
    this.severed = true;
    this.readyState = 3;
    this.ctx = null;
    this.wire?.terminate();
  }

  receive(message: string | ArrayBuffer): Promise<void> {
    const received = this.received(message);
    this.receiving.add(received);
    return received.finally(() => this.receiving.delete(received));
  }

  inFlight(): Promise<unknown> {
    return Promise.all(this.receiving);
  }

  private async received(message: string | ArrayBuffer): Promise<void> {
    try {
      const ctx = this.ctx;
      if (ctx === null || this.readyState === 3) return;
      await ctx.unblocked();
      await ctx.handler().webSocketMessage?.(this, message);
    } catch (error) {
      fault(error);
    } finally {
      this.link.toServer.arrived();
    }
  }

  async closed(code: number, reason: string, wasClean: boolean): Promise<void> {
    const release = flight.hold();
    try {
      const ctx = this.ctx;
      if (ctx === null || this.readyState === 3) return;
      this.readyState = 2;
      await ctx.unblocked();
      await ctx.handler().webSocketClose?.(this, code, reason, wasClean);
    } catch (error) {
      fault(error);
    } finally {
      this.readyState = 3;
      await this.inFlight();
      this.link.toServer.drop();
      release();
    }
  }

  private through(act: (wire: Wire) => void): void {
    if (this.severed) return;
    if (this.wire === null) this.queued.push(act);
    else act(this.wire);
  }
}

export class ClientEnd {
  readonly server: ServerSocket;

  constructor(server: ServerSocket) {
    this.server = server;
  }
}

class WebSocketPair {
  readonly 0: ClientEnd;
  readonly 1: ServerSocket;

  constructor() {
    const server = new ServerSocket();
    this[0] = new ClientEnd(server);
    this[1] = server;
  }
}

const NodeResponse = globalThis.Response;

class WorkerResponse extends NodeResponse {
  readonly webSocket: ClientEnd | null;

  constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: ClientEnd | null }) {
    const upgraded = init?.status === 101;
    super(upgraded ? null : body, upgraded ? { ...init, status: 200 } : init);
    this.webSocket = init?.webSocket ?? null;
    if (upgraded) Object.defineProperty(this, "status", { value: 101 });
  }

  static [Symbol.hasInstance](value: unknown): boolean {
    return Function.prototype[Symbol.hasInstance].call(NodeResponse, value);
  }
}

Object.assign(globalThis, { WebSocketPair, Response: WorkerResponse });
Object.defineProperty(globalThis.WebSocket, "READY_STATE_OPEN", { value: 1, configurable: true, writable: true });

export class DurableObjectState {
  readonly storage: Storage;
  readonly id: { name: string; toString(): string };
  object: object | null = null;
  onAbort: (() => void) | null = null;
  private readonly pending: Promise<unknown>[] = [];
  private readonly sockets: ServerSocket[] = [];
  private blocking: Promise<unknown> = Promise.resolve();

  constructor(name: string, storage: Storage = new Storage()) {
    this.id = { name, toString: () => name };
    this.storage = storage;
  }

  blockConcurrencyWhile<T>(run: () => Promise<T>): Promise<T> {
    const running = this.blocking.then(run);
    this.pending.push(running);
    this.blocking = running.then(
      () => undefined,
      () => undefined,
    );
    void running.catch((error: unknown) => {
      if (error instanceof AbortError) this.onAbort?.();
    });
    return running;
  }

  async unblocked(): Promise<void> {
    let blocking: Promise<unknown> | undefined;
    while (blocking !== this.blocking) {
      blocking = this.blocking;
      await blocking;
    }
  }

  waitUntil(promise: Promise<unknown>): void {
    this.pending.push(promise);
  }

  abort(reason: string): never {
    throw new AbortError(`the Durable Object ${this.id.name} aborted: ${reason}`);
  }

  acceptWebSocket(socket: ServerSocket): void {
    socket.ctx = this;
    this.sockets.push(socket);
  }

  getWebSockets(): ServerSocket[] {
    return this.sockets.filter((socket) => socket.readyState !== 3);
  }

  handler(): SocketHandler {
    if (this.object === null) throw new Error(`the Durable Object ${this.id.name} has no live object`);
    return this.object as SocketHandler;
  }

  sever(): Promise<unknown> {
    const severed = this.sockets.splice(0);
    for (const socket of severed) socket.sever();
    return Promise.all(severed.map((socket) => socket.inFlight()));
  }

  idle(): boolean {
    return this.pending.length === 0;
  }

  async settle(): Promise<void> {
    while (this.pending.length > 0) {
      await this.pending.shift()?.catch((error: unknown) => {
        if (error instanceof AbortError) return;
        throw error;
      });
    }
  }
}

type DurableObjectClass<T> = new (ctx: never, env: never) => T;

export class Namespace<T extends object> {
  readonly instances = new Map<string, { object: T; ctx: DurableObjectState }>();
  private readonly runtime: Runtime;
  private readonly create: (ctx: DurableObjectState) => T;
  private readonly holds = new Map<string, { gate: Promise<void>; arrived: () => void }>();
  private readonly seeded = new Map<string, Storage>();

  constructor(runtime: Runtime, create: (ctx: DurableObjectState) => T) {
    this.runtime = runtime;
    this.create = create;
  }

  hold(operation: string): { reached: Promise<void>; release(): void; fail(error: Error): void } {
    let release = (): void => undefined;
    let fail: (error: Error) => void = () => undefined;
    const gate = new Promise<void>((resolve, reject) => {
      release = resolve;
      fail = reject;
    });
    let arrived = (): void => undefined;
    const reached = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    this.holds.set(operation, { gate, arrived });
    return { reached, release, fail };
  }

  getByName(name: string): T {
    const holds = this.holds;
    const live = (): { object: T; ctx: DurableObjectState } => this.instance(name);
    return new Proxy(live().object, {
      get(_target, property) {
        const { object, ctx } = live();
        const value: unknown = Reflect.get(object, property, object);
        if (typeof value !== "function") return value;
        return async (...given: unknown[]) => {
          const args =
            property === "fetch" && !(given[0] instanceof Request)
              ? [new Request(String(given[0]), given[1] as RequestInit | undefined)]
              : given;
          const operation =
            property === "handle" || property === "handleForTenant"
              ? (args[0] as { operation?: string }).operation
              : undefined;
          const held = operation === undefined ? undefined : holds.get(operation);
          if (operation !== undefined && held !== undefined) {
            holds.delete(operation);
            const done = flight.hold();
            held.arrived();
            await held.gate.finally(done);
          }
          await ctx.unblocked();
          return value.apply(object, args);
        };
      },
    });
  }

  idFromName(name: string): string {
    return name;
  }

  get(id: string): T {
    return this.getByName(id);
  }

  restart(name: string): Promise<unknown> {
    const held = this.instance(name);
    const inFlight = held.ctx.sever();
    this.born(name, new DurableObjectState(name, held.ctx.storage));
    return inFlight;
  }

  hibernate(name: string): void {
    this.born(name, this.instance(name).ctx);
  }

  seed(name: string, storage: Storage): void {
    if (this.instances.has(name))
      throw new Error(`the Durable Object ${name} already runs, so it cannot take seeded storage`);
    this.seeded.set(name, storage);
  }

  instance(name: string): { object: T; ctx: DurableObjectState } {
    return this.instances.get(name) ?? this.born(name, new DurableObjectState(name, this.seeded.get(name)));
  }

  private born(name: string, ctx: DurableObjectState): { object: T; ctx: DurableObjectState } {
    ctx.onAbort = () => {
      ctx.storage.applyScheduledRestore();
      this.born(name, new DurableObjectState(name, ctx.storage));
    };
    const created = { object: this.create(ctx), ctx };
    ctx.object = created.object;
    this.instances.set(name, created);
    this.runtime.track(created);
    return created;
  }
}

export class Runtime {
  private readonly objects: { object: object; ctx: DurableObjectState }[] = [];

  constructor(start: number) {
    mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
  }

  namespace<T extends object>(Class: DurableObjectClass<T>, env: () => unknown): Namespace<T> {
    return new Namespace(this, (ctx) => new Class(ctx as never, env() as never));
  }

  stubs<T extends object>(create: (name: string) => T): Namespace<T> {
    return new Namespace(this, (ctx) => create(ctx.id.name));
  }

  track(held: { object: object; ctx: DurableObjectState }): void {
    this.objects.push(held);
  }

  now(): number {
    return Date.now();
  }

  idle(): boolean {
    return this.objects.every(({ ctx }) => ctx.idle());
  }

  async settle(): Promise<void> {
    for (const { ctx } of this.objects) await ctx.settle();
  }

  async advance(ms: number): Promise<void> {
    await this.settle();
    mock.timers.tick(ms);
    await this.settle();
  }

  close(): void {
    mock.timers.reset();
  }
}

const migrations = (directory: URL, from: string, before: string | undefined): string[] =>
  readdirSync(directory)
    .filter((file) => file.endsWith(".sql") && file >= from && (before === undefined || file < before))
    .sort();

const migrate = (db: DatabaseSync, directory: URL, from: string, before: string | undefined): DatabaseSync => {
  db.exec("PRAGMA foreign_keys = OFF");
  for (const name of migrations(directory, from, before)) db.exec(readFileSync(new URL(name, directory), "utf8"));
  db.exec("PRAGMA foreign_keys = ON");
  return db;
};

export const migratedDatabase = (directory: URL, before?: string): DatabaseSync =>
  migrate(new DatabaseSync(":memory:", { enableForeignKeyConstraints: false }), directory, "", before);

export const migrateForward = (db: DatabaseSync, directory: URL, from: string): DatabaseSync =>
  migrate(db, directory, from, undefined);

type D1Meta = { changes: number; rows_written: number };

class D1Statement {
  private params: unknown[] = [];
  private readonly sql: SqlStorage;
  private readonly query: string;

  constructor(sql: SqlStorage, query: string) {
    this.sql = sql;
    this.query = query;
  }

  bind(...params: unknown[]): D1Statement {
    this.params = params;
    return this;
  }

  async run(): Promise<{ results: Row[]; success: true; meta: D1Meta }> {
    const cursor = this.sql.exec(this.query, ...this.params);
    return {
      results: cursor.toArray(),
      success: true as const,
      meta: { changes: cursor.changed, rows_written: cursor.rowsWritten },
    };
  }

  all(): Promise<{ results: Row[]; success: true; meta: D1Meta }> {
    return this.run();
  }

  async first(column?: string): Promise<unknown> {
    const [row] = (await this.run()).results;
    if (row === undefined) return null;
    return column === undefined ? row : row[column];
  }

  async raw(): Promise<unknown[][]> {
    return this.sql.raw(this.query, ...this.params);
  }
}

export class D1Database {
  readonly sql: SqlStorage;

  constructor(db: DatabaseSync) {
    this.sql = new SqlStorage(db);
  }

  prepare(query: string): D1Statement {
    return new D1Statement(this.sql, query);
  }

  batch(statements: D1Statement[]): Promise<unknown[]> {
    return this.sql.inTransaction(() => Promise.all(statements.map((statement) => statement.run())));
  }
}

export class RateLimiter {
  private readonly perMinute: number;
  private readonly windows = new Map<string, { start: number; used: number }>();

  constructor(perMinute: number) {
    this.perMinute = perMinute;
  }

  limit({ key }: { key: string }): Promise<{ success: boolean }> {
    const start = Date.now() - (Date.now() % 60_000);
    const held = this.windows.get(key);
    const window = held?.start === start ? held : { start, used: 0 };
    window.used += 1;
    this.windows.set(key, window);
    return Promise.resolve({ success: window.used <= this.perMinute });
  }
}

type Stored = { body: Uint8Array; uploaded: Date; etag: string };
type StoreOperation = "get" | "head" | "delete" | "put" | "list";

class R2Object {
  readonly key: string;
  readonly uploaded: Date;
  readonly size: number;
  readonly etag: string;

  constructor(key: string, stored: Stored) {
    this.key = key;
    this.uploaded = stored.uploaded;
    this.size = stored.body.byteLength;
    this.etag = stored.etag;
  }
}

class R2ObjectBody extends R2Object {
  private readonly bytes: Uint8Array;

  constructor(key: string, stored: Stored, bytes: Uint8Array) {
    super(key, stored);
    this.bytes = bytes;
  }

  get body(): ReadableStream<Uint8Array> {
    let at = 0;
    return new ReadableStream<Uint8Array>({
      pull: (controller) => {
        if (at >= this.bytes.byteLength) {
          controller.close();
          return;
        }
        controller.enqueue(this.bytes.slice(at, at + 65536));
        at += 65536;
      },
    });
  }

  async text(): Promise<string> {
    return new TextDecoder().decode(this.bytes);
  }

  async json(): Promise<unknown> {
    return JSON.parse(await this.text());
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    return this.bytes.slice().buffer;
  }
}

const firstAtOrAbove = (sorted: string[], key: string): number => {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((sorted[middle] ?? "") < key) low = middle + 1;
    else high = middle;
  }
  return low;
};

export class R2Bucket {
  private readonly objects = new Map<string, Stored>();
  private keys: string[] = [];

  copy(): [string, Stored][] {
    return [...this.objects];
  }

  gets = 0;
  private hold: { key: string; reached: () => void; released: Promise<void> } | null = null;
  failure: { operation: StoreOperation; prefix: string } | null = null;

  async put(
    key: string,
    value: string | ArrayBuffer | Uint8Array,
    options?: { onlyIf?: { etagDoesNotMatch?: string } },
  ): Promise<R2Object | null> {
    this.fails("put", key);
    if (options?.onlyIf?.etagDoesNotMatch === "*" && this.objects.has(key)) return null;
    const body = typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);
    const stored = { body, uploaded: new Date(Date.now()), etag: createHash("md5").update(body).digest("hex") };
    if (!this.objects.has(key)) this.keys.splice(firstAtOrAbove(this.keys, key), 0, key);
    this.objects.set(key, stored);
    return new R2Object(key, stored);
  }

  get(
    key: string,
    options: { range?: { offset: number; length: number }; onlyIf: { etagDoesNotMatch?: string } },
  ): Promise<R2ObjectBody | R2Object | null>;
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<R2ObjectBody | null>;
  async get(
    key: string,
    options?: { range?: { offset: number; length: number }; onlyIf?: { etagDoesNotMatch?: string } },
  ): Promise<R2ObjectBody | R2Object | null> {
    await this.held(key);
    this.gets += 1;
    this.fails("get", key);
    const stored = this.objects.get(key);
    if (stored !== undefined && stored.etag === options?.onlyIf?.etagDoesNotMatch) return new R2Object(key, stored);
    return this.read(key, options?.range);
  }

  async head(key: string): Promise<R2ObjectBody | null> {
    await this.held(key);
    this.fails("head", key);
    return this.read(key, undefined);
  }

  private async held(key: string): Promise<void> {
    const hold = this.hold;
    if (hold?.key !== key) return;
    this.hold = null;
    hold.reached();
    await hold.released;
  }

  holdsRead(key: string): { reached: Promise<void>; release: () => void } {
    let reached = (): void => undefined;
    let release = (): void => undefined;
    const arrived = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.hold = { key, reached, released };
    return { reached: arrived, release };
  }

  private read(key: string, range: { offset: number; length: number } | undefined): R2ObjectBody | null {
    const object = this.objects.get(key);
    if (object === undefined) return null;
    if (range === undefined) return new R2ObjectBody(key, object, object.body);
    return new R2ObjectBody(key, object, object.body.subarray(range.offset, range.offset + range.length));
  }

  private fails(operation: StoreOperation, key: string): void {
    if (this.failure?.operation !== operation || !key.startsWith(this.failure.prefix)) return;
    throw new Error(`${operation}: We encountered an internal error. Please try again. (10001)`);
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.fails("delete", key);
    const gone = new Set(Array.isArray(keys) ? keys : [keys]);
    for (const key of gone) this.objects.delete(key);
    this.keys = this.keys.filter((key) => !gone.has(key));
  }

  async list(options?: {
    prefix?: string;
    cursor?: string;
    startAfter?: string;
    limit?: number;
  }): Promise<
    { objects: R2ObjectBody[]; truncated: true; cursor: string } | { objects: R2ObjectBody[]; truncated: false }
  > {
    this.fails("list", options?.prefix ?? "");
    return this.listed(options);
  }

  private listed(options?: {
    prefix?: string;
    cursor?: string;
    startAfter?: string;
    limit?: number;
  }): { objects: R2ObjectBody[]; truncated: true; cursor: string } | { objects: R2ObjectBody[]; truncated: false } {
    const prefix = options?.prefix ?? "";
    const after = options?.cursor ?? options?.startAfter ?? "";
    const limit = options?.limit ?? 1000;
    const page: string[] = [];
    let at = after < prefix ? firstAtOrAbove(this.keys, prefix) : firstAtOrAbove(this.keys, `${after}\0`);
    for (; at < this.keys.length && page.length <= limit; at++) {
      const key = this.keys[at] ?? "";
      if (!key.startsWith(prefix)) break;
      page.push(key);
    }
    const listed = page.slice(0, limit);
    const objects = listed.flatMap((key) => this.read(key, undefined) ?? []);
    const last = listed.at(-1);
    if (page.length > limit && last !== undefined) return { objects, truncated: true, cursor: last };
    return { objects, truncated: false };
  }
}
