import live, { type Env, EventChannel as LiveEventChannel, Tenant as LiveTenant } from "../src/index.ts";
import type { ArchiveMessage } from "../src/session-archive.ts";
import type { Clock, WorkMessage } from "../src/work.ts";
import { heldClock } from "./held-clock.ts";

export * from "../src/index.ts";

const FLEET_LOOKUP = 'where "hosts"."tenant_id" = ?';
const HOST_UPDATE = 'update "hosts" set';
const TRANSCRIPTS = "turn_transcripts";
const ROW_INSERT = 'insert into "turn_transcripts"';
const ROWS_DELETE = 'delete from "turn_transcripts"';
const OVERLOADED = "D1_ERROR: D1 DB is overloaded. Requests queued for too long.";
const READ_DEPTH_REACHED = "get: The request exceeded the maximum Workers subrequest depth. (10034)";

const wallClock = Date.now;
let passed = 0;
let releaseId = "first";
const wakingTenants = new Set<string>();
const movingTenants = new Set<string>();
Date.now = () => wallClock() + passed;

const listed: string[] = [];
const listing = (store: R2Bucket): R2Bucket =>
  new Proxy(store, {
    get: (target, name) => {
      if (name !== "list") return Reflect.get(target, name).bind(target);
      return (options?: R2ListOptions) => {
        listed.push(options?.prefix ?? "");
        return target.list(options);
      };
    },
  });

export default {
  ...live,
  fetch: (request, env) => live.fetch(request, { ...env, STORE: listing(env.STORE) }),
  queue: (batch, env) => live.queue(batch, { ...env, STORE: listing(env.STORE) }),
} satisfies ExportedHandler<Env>;

type Failure = "Read" | "Forget" | "Archive" | "Queue" | "Clock" | "Table" | "Judge";
type Told = { name: string; dueAt?: string; cron?: string; work?: WorkMessage["work"] };
type Step = "Fleet" | "Revoking" | "Revoked" | "Row" | "File";
type Delivery = { metrics: unknown; stored: boolean };
type Reset = { messageType: string; when: "Before" | "After" };

export class EventChannel extends LiveEventChannel {
  private held: PromiseWithResolvers<void> | null = null;

  holdLines(): void {
    this.held = Promise.withResolvers<void>();
  }

  releaseLines(): void {
    this.held?.resolve();
  }

  override async lines(...input: Parameters<LiveEventChannel["lines"]>): Promise<void> {
    await this.held?.promise;
    return super.lines(...input);
  }
}

export class Tenant extends LiveTenant {
  private readonly handling = new Set<Promise<unknown>>();
  private queued: WorkMessage[] = [];
  private heard: string[] = [];
  private deliveries: Delivery[] = [];
  private noticed: () => void = () => undefined;
  private told: Told[] = [];
  private refusedFiles: string | null = null;
  private deletesAtOnce = false;
  private ringsForReal = false;
  private deletionDelays: (number | undefined)[] = [];
  private failure: Failure | null = null;
  private failures = 0;
  private resets: Reset | null = null;
  private held: Step | null = null;
  private readonly clockOfTest = heldClock(String(this.ctx.id.name));
  private readonly arrival = Promise.withResolvers<void>();
  private readonly departure = Promise.withResolvers<void>();

  constructor(...[ctx, env]: ConstructorParameters<typeof LiveTenant>) {
    super(ctx, env);
    const DB = new Proxy(env.DB, {
      get: (db, name) => {
        if (name !== "prepare") return Reflect.get(db, name).bind(db);
        return (query: string) => {
          if (query.includes(TRANSCRIPTS) && this.fails("Table")) throw new Error(OVERLOADED);
          if (query.startsWith(ROWS_DELETE) && this.fails("Forget")) throw new Error(OVERLOADED);
          return this.slowed(query, db.prepare(query));
        };
      },
    });
    const STORE = new Proxy(listing(env.STORE), {
      get: (store, name) => {
        if (name === "get" && this.fails("Read")) return () => Promise.reject(new Error(READ_DEPTH_REACHED));
        const call = Reflect.get(store, name).bind(store);
        if (name !== "get" && name !== "put") return call;
        return async (key: string, ...input: unknown[]) => {
          if (this.refusedFiles !== null && key.includes(this.refusedFiles)) throw new Error("the store refuses");
          if (name === "put") await this.reach("File");
          return call(key, ...input);
        };
      },
    });
    const queue = new Proxy(env.WORK, {
      get: () => async (messages: { body: WorkMessage }[]) => {
        if (this.fails("Queue")) throw new Error("the queue is full");
        this.queued.push(...messages.map(({ body }) => body));
        const judged = messages.filter(({ body }) => body.work.type === "JudgeTurn");
        if (judged.length > 0) await env.CALLS.sendBatch(judged);
        const wakes = messages.filter(({ body }) => body.work.type === "WakeSubscription");
        if (wakes.length > 0 && wakingTenants.has(String(ctx.id.name))) await env.WORK.sendBatch(wakes);
        const direct = messages.filter(({ body }) =>
          ["RecordMetrics", "SessionStepDue", "HostDrainDue"].includes(body.work.type),
        );
        if (direct.length > 0) await env.WORK.sendBatch(direct);
      },
    });
    const tell = (told: Told): void => {
      if (this.fails("Clock")) throw new Error("the clock is down");
      this.told.push(told);
    };
    const SESSION_ARCHIVE = new Proxy(env.SESSION_ARCHIVE, {
      get:
        (queue, name) =>
        async (messages: { body: object; delaySeconds?: number }[]): Promise<unknown> => {
          if (messages.some(({ body }) => "work" in body)) {
            if (this.fails("Archive")) throw new Error("the queue is full");
            if (movingTenants.has(String(ctx.id.name)))
              await env.SESSION_ARCHIVE.sendBatch(messages.map(({ body }) => ({ body: body as ArchiveMessage })));
            return;
          }
          this.deletionDelays.push(...messages.map(({ delaySeconds }) => delaySeconds));
          const sent = this.deletesAtOnce ? messages.map((each) => ({ ...each, delaySeconds: 0 })) : messages;
          return Reflect.get(queue, name).call(queue, sent);
        },
    });
    const CLOCK: Clock = {
      schedule: async (input) => {
        const { name, timing, work, dueAt } = input;
        tell({ name, work, dueAt, ...(timing.kind === "At" ? {} : { cron: timing.expression }) });
        if (this.ringsForReal) return env.CLOCK.schedule(input);
        return this.clockOfTest.schedule(input);
      },
      cancel: async (key) => {
        tell({ name: key.name });
        if (this.ringsForReal) await env.CLOCK.cancel(key);
        await this.clockOfTest.cancel(key);
      },
    };
    this.env = { ...env, DB, STORE, SESSION_ARCHIVE, WORK: queue, CALLS: queue, CLOCK };
    this.env.CF_VERSION_METADATA = { ...env.CF_VERSION_METADATA, id: releaseId };
  }

  private slowed(query: string, statement: D1PreparedStatement): D1PreparedStatement {
    if (query.startsWith(HOST_UPDATE)) return this.heldAround("Revoked", statement, "Revoking");
    if (query.startsWith(ROW_INSERT)) return this.heldAround("Row", statement);
    if (!query.includes(FLEET_LOOKUP)) return statement;
    return new Proxy(statement, {
      get: (target, name) => {
        if (name === "bind") return (...values: unknown[]) => this.slowed(query, target.bind(...values));
        const read = Reflect.get(target, name);
        return typeof read !== "function"
          ? read
          : async (...input: unknown[]) => {
              await this.reach("Fleet");
              return Reflect.apply(read, target, input);
            };
      },
    });
  }

  private heldAround(after: Step, statement: D1PreparedStatement, before?: Step): D1PreparedStatement {
    return new Proxy(statement, {
      get: (target, name) => {
        if (name === "bind") return (...values: unknown[]) => this.heldAround(after, target.bind(...values), before);
        if (name !== "run") return Reflect.get(target, name);
        return async () => {
          if (before !== undefined) await this.reach(before);
          const updated = await target.run();
          await this.reach(after);
          return updated;
        };
      },
    });
  }

  private async reach(step: Step): Promise<void> {
    if (this.held !== step) return;
    this.held = null;
    this.arrival.resolve();
    await this.departure.promise;
  }

  private fails(failure: Failure): boolean {
    if (this.failure !== failure || this.failures === 0) return false;
    this.failures -= 1;
    return true;
  }

  failNext(failure: Failure, failures = 1): void {
    this.failure = failure;
    this.failures = failures;
  }

  takeQueued(): WorkMessage[] {
    const { queued } = this;
    this.queued = [];
    return queued;
  }

  override hostSent(...input: Parameters<LiveTenant["hostSent"]>): ReturnType<LiveTenant["hostSent"]> {
    this.heard.push((input[2] as { type: string }).type);
    return super.hostSent(...input);
  }

  override recordMetrics(...input: Parameters<LiveTenant["recordMetrics"]>): Promise<void> {
    const recorded = super.recordMetrics(...input);
    const note = (stored: boolean) => (): void => {
      this.deliveries.push({ metrics: input[0].metrics, stored });
      this.noticed();
    };
    recorded.then(note(true), note(false));
    return recorded;
  }

  async takeDeliveries(count: number): Promise<Delivery[]> {
    while (this.deliveries.length < count)
      await new Promise<void>((resolve) => {
        this.noticed = resolve;
      });
    return this.deliveries.splice(0);
  }

  takeHeard(): string[] {
    return this.heard.splice(0);
  }

  deleteAtOnce(): void {
    this.deletesAtOnce = true;
  }

  refuseFiles(part: string): void {
    this.refusedFiles = part;
  }

  takeListed(): string[] {
    return listed.splice(0);
  }

  takeTold(): Told[] {
    const { told } = this;
    this.told = [];
    return told;
  }

  wakeForReal(): void {
    wakingTenants.add(String(this.ctx.id.name));
  }

  moveForReal(): void {
    movingTenants.add(String(this.ctx.id.name));
  }

  ringDue(): Promise<void> {
    return this.clockOfTest.ringDue((work, dueAt) => this.due(work, dueAt, false));
  }

  ringForReal(): void {
    this.ringsForReal = true;
  }

  takeDeletionDelays(): (number | undefined)[] {
    return this.deletionDelays.splice(0);
  }

  resetOn(reset: Reset): void {
    this.resets = reset;
  }

  hold(step: Step): void {
    this.held = step;
  }

  reached(): Promise<void> {
    return this.arrival.promise;
  }

  async release(): Promise<void> {
    this.departure.resolve();
    await Promise.allSettled(this.handling);
  }

  override async judgement(...input: Parameters<LiveTenant["judgement"]>): ReturnType<LiveTenant["judgement"]> {
    if (this.fails("Judge")) throw new Error("the tenant is away");
    return super.judgement(...input);
  }

  override async judgingFailed(...input: Parameters<LiveTenant["judgingFailed"]>): Promise<void> {
    if (this.fails("Judge")) throw new Error("the tenant is away");
    return super.judgingFailed(...input);
  }

  pass(ms: number): number {
    passed += ms;
    return Date.now();
  }

  reset(release = releaseId): never {
    releaseId = release;
    this.ctx.abort("Tenant API reset onto the deployed code");
    throw new Error("the tenant was reset");
  }

  private async answer(...input: Parameters<LiveTenant["handle"]>): ReturnType<LiveTenant["handle"]> {
    const { resets } = this;
    if (resets === null || !JSON.stringify(input).includes(`"${resets.messageType}"`)) return super.handle(...input);
    this.resets = null;
    if (resets.when === "After") {
      await super.handle(...input);
      await this.ctx.storage.sync();
    }
    return this.reset();
  }

  override handle(...input: Parameters<LiveTenant["handle"]>): ReturnType<LiveTenant["handle"]> {
    const handled = this.answer(...input);
    this.handling.add(handled);
    const settled = (): boolean => this.handling.delete(handled);
    handled.then(settled, settled);
    return handled;
  }
}
