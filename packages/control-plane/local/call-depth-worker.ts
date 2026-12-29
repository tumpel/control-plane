import live, {
  type Env,
  EventChannel as LiveEventChannel,
  HostChannel as LiveHostChannel,
  Tenant as LiveTenant,
} from "../src/index.ts";
import type { CopyTurn } from "../src/old-transcripts.ts";
import type { Clock, WorkMessage } from "../src/work.ts";
import { heldClock } from "./held-clock.ts";

export * from "../src/index.ts";

const CALL_DEPTH_LIMIT = 16;
const HOST_LOOKUP_MS = 20;
const HOST_LOOKUP = '"hosts"."host_id" = ?';
const FLEET_LOOKUP = 'where "hosts"."tenant_id" = ?';
const HOST_UPDATE = 'update "hosts" set';
const TRANSCRIPTS = "turn_transcripts";
const ROW_INSERT = 'insert into "turn_transcripts"';
const OVERLOADED = "D1_ERROR: D1 DB is overloaded. Requests queued for too long.";
const DEPTH_REACHED = "Subrequest depth limit exceeded.";
const READ_DEPTH_REACHED = "get: The request exceeded the maximum Workers subrequest depth. (10034)";

const wallClock = Date.now;
let passed = 0;
let releaseId = "first";
const wakingTenants = new Set<string>();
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

type CopyStep = "Free" | "Hold" | "Held" | "Fail" | "RefuseSecondFile";
let copyStep: CopyStep = "Free";
let refusedDeletes = 0;

const holding = (store: R2Bucket): R2Bucket =>
  new Proxy(store, {
    get: (target, name) => {
      if (name === "delete")
        return async (keys: string | string[]) => {
          if (refusedDeletes === 0) return target.delete(keys);
          refusedDeletes -= 1;
          throw new Error("the store refuses");
        };
      if (name !== "put") return Reflect.get(target, name);
      return async (key: string, value: Uint8Array, options?: R2PutOptions) => {
        if (copyStep === "Hold") copyStep = "Held";
        while (copyStep === "Held") await scheduler.wait(20);
        if (copyStep === "RefuseSecondFile" && key.endsWith("/2.jsonl")) throw new Error("the store refuses");
        const stored = await target.put(key, value, options);
        if (copyStep !== "Fail") return stored;
        copyStep = "Free";
        throw new Error("the consumer stopped");
      };
    },
  });

const retriedAtOnce = (batch: MessageBatch): MessageBatch => {
  const messages = batch.messages.map((message) => ({
    id: message.id,
    timestamp: message.timestamp,
    body: message.body,
    attempts: message.attempts,
    ack: () => message.ack(),
    retry: () => message.retry(),
  }));
  return {
    queue: batch.queue,
    metadata: batch.metadata,
    messages,
    ackAll: () => batch.ackAll(),
    retryAll: () => batch.retryAll(),
  };
};

export default {
  ...live,
  fetch: (request, env) => live.fetch(request, { ...env, STORE: listing(env.STORE) }),
  queue: (batch, env) => live.queue(retriedAtOnce(batch), { ...env, STORE: holding(listing(env.STORE)) }),
} satisfies ExportedHandler<Env>;

type Failure = "Depth" | "Read" | "Lookup" | "Queue" | "Archive" | "Clock" | "Table" | "Judge";
type Told = { name: string; dueAt?: string; cron?: string; work?: WorkMessage["work"] };
type Step = "Lookup" | "Fleet" | "Wake" | "Revoked" | "Row";
type Delivery = { metrics: unknown; stored: boolean };
type Reset = { messageType: string; when: "Before" | "After" };

type Request = { callDepth: number };
type Stub = Record<string, (...input: unknown[]) => Promise<unknown>>;

const isRequest = (value: unknown): value is Request =>
  typeof value === "object" && value !== null && "callDepth" in value;

class OpenRequests {
  private readonly open: Request[] = [];

  async run<Input extends unknown[], Output>(
    input: Input,
    handle: (...input: Input) => Output | Promise<Output>,
  ): Promise<Output> {
    const last = input.at(-1);
    const request = isRequest(last) ? last : { callDepth: 0 };
    this.open.push(request);
    try {
      return await handle(...((isRequest(last) ? input.slice(0, -1) : input) as Input));
    } finally {
      this.open.splice(this.open.indexOf(request), 1);
    }
  }

  callsTo<Namespace extends object>(
    namespace: Namespace,
    before: (method: string) => Promise<void> = async () => undefined,
  ): Namespace {
    const counted = (stub: Stub): Stub =>
      new Proxy(stub, {
        get:
          (_, method) =>
          async (...input: unknown[]) => {
            await before(String(method));
            return stub[String(method)]?.(...input, this.next());
          },
      });
    return new Proxy(namespace, {
      get: (target, name) => {
        const own = Reflect.get<object, string | symbol>(target, name).bind(target);
        return name === "get" || name === "getByName" ? (id: unknown) => counted(own(id)) : own;
      },
    });
  }

  private next(): Request {
    const callDepth = (this.open.at(-1)?.callDepth ?? 0) + 1;
    if (callDepth > CALL_DEPTH_LIMIT) throw new Error(DEPTH_REACHED);
    return { callDepth };
  }
}

export class HostChannel extends LiveHostChannel {
  private readonly requests = new OpenRequests();
  private readonly hungUp = Promise.withResolvers<void>();

  constructor(...[ctx, env]: ConstructorParameters<typeof LiveHostChannel>) {
    super(ctx, env);
    this.env = { ...env, TENANT: this.requests.callsTo(env.TENANT) };
  }

  override webSocketMessage(...input: Parameters<LiveHostChannel["webSocketMessage"]>): Promise<void> {
    return this.requests.run(input, (...own) => super.webSocketMessage(...own));
  }

  override webSocketClose(...input: Parameters<LiveHostChannel["webSocketClose"]>): Promise<void> {
    this.hungUp.resolve();
    return super.webSocketClose(...input);
  }

  untilClosed(): Promise<void> {
    return this.hungUp.promise;
  }

  override send(...input: Parameters<LiveHostChannel["send"]>): ReturnType<LiveHostChannel["send"]> {
    return this.requests.run(input, (...own) => super.send(...own));
  }

  override welcome(...input: Parameters<LiveHostChannel["welcome"]>): Promise<void> {
    return this.requests.run(input, (...own) => super.welcome(...own));
  }
}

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
  private readonly requests = new OpenRequests();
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
  private copies = 0;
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
          return call(key, ...input);
        };
      },
    });
    const HOST = this.requests.callsTo(env.HOST, async (method) => {
      if (method === "raiseWake") await this.reach("Wake");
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
        async (messages: { delaySeconds?: number }[]): Promise<unknown> => {
          if (this.fails("Archive")) throw new Error("the queue is full");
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
    this.env = { ...env, DB, STORE, HOST, SESSION_ARCHIVE, WORK: queue, CALLS: queue, CLOCK };
    this.env.CF_VERSION_METADATA = { ...env.CF_VERSION_METADATA, id: releaseId };
  }

  private slowed(query: string, statement: D1PreparedStatement): D1PreparedStatement {
    if (query.startsWith(HOST_UPDATE)) return this.heldAfter("Revoked", statement);
    if (query.startsWith(ROW_INSERT)) return this.heldAfter("Row", statement);
    const step = query.includes(HOST_LOOKUP) ? "Lookup" : query.includes(FLEET_LOOKUP) ? "Fleet" : null;
    if (step === null) return statement;
    return new Proxy(statement, {
      get: (target, name) => {
        if (name === "bind") return (...values: unknown[]) => this.slowed(query, target.bind(...values));
        const read = Reflect.get(target, name);
        return typeof read !== "function"
          ? read
          : async (...input: unknown[]) => {
              await (step === "Fleet" ? this.reach(step) : this.lookUp());
              return Reflect.apply(read, target, input);
            };
      },
    });
  }

  private heldAfter(step: Step, statement: D1PreparedStatement): D1PreparedStatement {
    return new Proxy(statement, {
      get: (target, name) => {
        if (name === "bind") return (...values: unknown[]) => this.heldAfter(step, target.bind(...values));
        if (name !== "run") return Reflect.get(target, name);
        return async () => {
          const updated = await target.run();
          await this.reach(step);
          return updated;
        };
      },
    });
  }

  private async lookUp(): Promise<void> {
    if (this.fails("Lookup")) throw new Error(DEPTH_REACHED);
    if (this.held !== "Lookup") return scheduler.wait(HOST_LOOKUP_MS);
    await this.reach("Lookup");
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

  ringDue(): Promise<void> {
    return this.clockOfTest.ringDue((work, dueAt) => this.due(work, dueAt, false));
  }

  ringForReal(): void {
    this.ringsForReal = true;
  }

  takeDeletionDelays(): (number | undefined)[] {
    return this.deletionDelays.splice(0);
  }

  alarmAt(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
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

  override async oldTurnCopied(...input: Parameters<LiveTenant["oldTurnCopied"]>): Promise<void> {
    await super.oldTurnCopied(...input);
    if (input[0].turn !== null) this.copies += 1;
  }

  keepCopyPlace(key: string, place: CopyTurn): void {
    this.ctx.storage.kv.put(key, place);
  }

  copiesEnded(): number {
    return this.copies;
  }

  setCopyStep(step: CopyStep): void {
    copyStep = step;
  }

  refuseDeletes(times: number): void {
    refusedDeletes = times;
  }

  copyIsHeld(): boolean {
    return copyStep === "Held";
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

  async ring(): Promise<void> {
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > Date.now()) return;
    await this.ctx.storage.deleteAlarm();
    await this.alarm();
  }

  reset(release = releaseId): never {
    releaseId = release;
    this.ctx.abort("Tenant API reset onto the deployed code");
    throw new Error("the tenant was reset");
  }

  override handle(...input: Parameters<LiveTenant["handle"]>): ReturnType<LiveTenant["handle"]> {
    const handled = this.requests.run(input, async (...own) => {
      const request = JSON.stringify(own);
      if (request.includes('"TurnLines"') && this.fails("Depth")) throw new Error(DEPTH_REACHED);
      const { resets } = this;
      if (resets === null || !request.includes(`"${resets.messageType}"`)) return super.handle(...own);
      this.resets = null;
      if (resets.when === "After") {
        await super.handle(...own);
        await this.ctx.storage.sync();
      }
      return this.reset();
    });
    this.handling.add(handled);
    const settled = (): boolean => this.handling.delete(handled);
    handled.then(settled, settled);
    return handled;
  }
}
