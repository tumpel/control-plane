import live, { type Env, HostChannel as LiveHostChannel, Tenant as LiveTenant } from "../src/index.ts";
import type { Clock, WorkMessage } from "../src/work.ts";

export * from "../src/index.ts";

const CALL_DEPTH_LIMIT = 16;
const HOST_LOOKUP_MS = 20;
const HOST_LOOKUP = '"hosts"."host_id" = ?';
const FLEET_LOOKUP = 'where "hosts"."tenant_id" = ?';
const HOST_UPDATE = 'update "hosts" set';
const TRANSCRIPTS = "turn_transcripts";
const DEPTH_REACHED = "Subrequest depth limit exceeded.";
const READ_DEPTH_REACHED = "get: The request exceeded the maximum Workers subrequest depth. (10034)";

const wallClock = Date.now;
let passed = 0;
let releaseId = "first";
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
} satisfies ExportedHandler<Env>;

const lost = () => Promise.reject(new Error("D1_ERROR: Network connection lost."));
const lostStatement: object = { bind: () => lostStatement, run: lost, all: lost, raw: lost, first: lost };

type Failure = "Depth" | "Read" | "Lookup" | "Queue" | "Table" | "Next" | "Judge" | "Clock";
type Told = { name: string; dueAt?: string; cron?: string; work?: WorkMessage["work"] };
type Step = "Lookup" | "Fleet" | "Wake" | "Revoked" | "Publish";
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

export class Tenant extends LiveTenant {
  private readonly requests = new OpenRequests();
  private readonly handling = new Set<Promise<unknown>>();
  private queued: WorkMessage[] = [];
  private heard: string[] = [];
  private told: Told[] = [];
  private ringsForReal = false;
  private deletionDelays: (number | undefined)[] = [];
  private failure: Failure | null = null;
  private failures = 0;
  private resets: Reset | null = null;
  private held: Step | null = null;
  private readonly arrival = Promise.withResolvers<void>();
  private readonly departure = Promise.withResolvers<void>();

  constructor(...[ctx, env]: ConstructorParameters<typeof LiveTenant>) {
    super(ctx, env);
    const DB = new Proxy(env.DB, {
      get: (db, name) => {
        if (name !== "prepare") return Reflect.get(db, name).bind(db);
        return (query: string) => {
          if (query.includes(TRANSCRIPTS) && this.fails("Table")) return lostStatement;
          return this.slowed(query, db.prepare(query));
        };
      },
    });
    const STORE = new Proxy(listing(env.STORE), {
      get: (store, name) => {
        if (name === "get" && this.fails("Read")) return () => Promise.reject(new Error(READ_DEPTH_REACHED));
        return Reflect.get(store, name).bind(store);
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
          this.deletionDelays.push(...messages.map(({ delaySeconds }) => delaySeconds));
          return Reflect.get(queue, name).call(queue, messages);
        },
    });
    const CLOCK: Clock = {
      schedule: async (input) => {
        const { tenantId, name, timing, work, dueAt } = input;
        tell({ name, work, dueAt, ...(timing.kind === "At" ? {} : { cron: timing.expression }) });
        if (this.ringsForReal) return env.CLOCK.schedule(input);
        return { tenantId, name, timing, nextAt: dueAt };
      },
      cancel: async (key) => {
        tell({ name: key.name });
        if (this.ringsForReal) await env.CLOCK.cancel(key);
      },
    };
    this.env = { ...env, DB, STORE, HOST, SESSION_ARCHIVE, WORK: queue, CALLS: queue, CLOCK };
    this.env.CF_VERSION_METADATA = { ...env.CF_VERSION_METADATA, id: releaseId };
  }

  private slowed(query: string, statement: D1PreparedStatement): D1PreparedStatement {
    if (query.startsWith(HOST_UPDATE)) return this.heldAfter(statement);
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

  private heldAfter(statement: D1PreparedStatement): D1PreparedStatement {
    return new Proxy(statement, {
      get: (target, name) => {
        if (name === "bind") return (...values: unknown[]) => this.heldAfter(target.bind(...values));
        if (name !== "run") return Reflect.get(target, name);
        return async () => {
          const updated = await target.run();
          await this.reach("Revoked");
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

  takeHeard(): string[] {
    return this.heard.splice(0);
  }

  takeListed(): string[] {
    return listed.splice(0);
  }

  takeTold(): Told[] {
    const { told } = this;
    this.told = [];
    return told;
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

  async ring(retryCount = 0): Promise<void> {
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > Date.now()) return;
    await this.ctx.storage.deleteAlarm();
    await this.alarm({ retryCount, isRetry: retryCount > 0, scheduledTime: alarm });
  }

  reset(release = releaseId): never {
    releaseId = release;
    this.ctx.abort("Tenant API reset onto the deployed code");
    throw new Error("the tenant was reset");
  }

  protected override async startWaiting(...input: Parameters<LiveTenant["startWaiting"]>): Promise<void> {
    if (this.fails("Next")) throw new Error(DEPTH_REACHED);
    return super.startWaiting(...input);
  }

  override handle(...input: Parameters<LiveTenant["handle"]>): ReturnType<LiveTenant["handle"]> {
    const handled = this.requests.run(input, async (...own) => {
      const request = JSON.stringify(own);
      if (request.includes('"publishRuling"')) await this.reach("Publish");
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
