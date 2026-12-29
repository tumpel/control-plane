import {
  HostChannel as LiveHostChannel,
  Tenant as LiveTenant,
  TenantMetrics as LiveTenantMetrics,
} from "../src/index.ts";
import type { Clock, DueWork } from "../src/work.ts";

export * from "../src/index.ts";
export { default } from "../src/index.ts";

let now = Date.UTC(2100, 0);
Date.now = () => now;

export class HostChannel extends LiveHostChannel {
  private hungUp: () => void = () => undefined;
  private readonly hangUp = new Promise<void>((resolve) => {
    this.hungUp = resolve;
  });
  private readonly askStarts = Promise.withResolvers<void>();
  private readonly askEnds = Promise.withResolvers<void>();
  private onAsk = <Answer>(answer: () => Promise<Answer>): Promise<Answer> => answer();
  private readonly cancelRefusals = Promise.withResolvers<void>();
  private refusesCancel = false;
  private readonly steerStarts = Promise.withResolvers<void>();
  private readonly steerEnds = Promise.withResolvers<void>();
  private holdsSteers = false;

  override async webSocketClose(socket: WebSocket): Promise<void> {
    await super.webSocketClose(socket);
    this.hungUp();
  }

  closeHandled(): Promise<void> {
    return this.hangUp;
  }

  override askedSnapshots(): ReturnType<LiveHostChannel["askedSnapshots"]> {
    return this.onAsk(() => super.askedSnapshots());
  }

  override askSnapshot(
    ...input: Parameters<LiveHostChannel["askSnapshot"]>
  ): ReturnType<LiveHostChannel["askSnapshot"]> {
    return this.onAsk(() => super.askSnapshot(...input));
  }

  override send(...input: Parameters<LiveHostChannel["send"]>): ReturnType<LiveHostChannel["send"]> {
    if (!this.refusesCancel || input[0].type !== "TurnCancel") return super.send(...input);
    this.refusesCancel = false;
    this.cancelRefusals.resolve();
    return Promise.reject(new Error("the host object did not take the cancel"));
  }

  override async steer(...input: Parameters<LiveHostChannel["steer"]>): Promise<void> {
    if (this.holdsSteers) {
      this.holdsSteers = false;
      this.steerStarts.resolve();
      await this.steerEnds.promise;
    }
    super.steer(...input);
  }

  holdSteers(): void {
    this.holdsSteers = true;
  }

  steersStarted(): Promise<void> {
    return this.steerStarts.promise;
  }

  finishSteers(): void {
    this.steerEnds.resolve();
  }

  refuseCancel(): void {
    this.refusesCancel = true;
  }

  cancelRefused(): Promise<void> {
    return this.cancelRefusals.promise;
  }

  restart(): void {
    this.ctx.abort("the host object restarted");
  }

  refuseAsk(): void {
    this.onAsk = () => {
      this.onAsk = (answer) => answer();
      this.askStarts.resolve();
      return Promise.reject(new Error("the host object did not answer"));
    };
  }

  holdAsk(): void {
    this.onAsk = async (answer) => {
      this.onAsk = (next) => next();
      const answered = await answer();
      this.askStarts.resolve();
      await this.askEnds.promise;
      return answered;
    };
  }

  askStarted(): Promise<void> {
    return this.askStarts.promise;
  }

  finishAsk(): void {
    this.askEnds.resolve();
  }

  async pass(ms: number, hostId: string): Promise<number> {
    now += ms;
    const hosts = this.env.HOST as unknown as DurableObjectNamespace<HostChannel>;
    await hosts.getByName(hostId).ring();
    return now;
  }

  async ring(): Promise<void> {
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > now) return;
    await this.ctx.storage.deleteAlarm();
    await this.alarm();
  }
}

export class TenantMetrics extends LiveTenantMetrics {
  private readonly batches: unknown[] = [];
  private stored: () => void = () => undefined;

  override record(batch: unknown): { metric: string; kind: string }[] {
    const kinds = super.record(batch);
    this.batches.push(batch);
    this.stored();
    return kinds;
  }

  async recorded(count: number): Promise<unknown[]> {
    while (this.batches.length < count) {
      await new Promise<void>((resolve) => {
        this.stored = resolve;
      });
    }
    return this.batches;
  }
}

const WRITE_CONFIRMED_MS = 20;
const starts = new Map<string, number>();
const olderTenants = new Set<string>();

export class Tenant extends LiveTenant {
  private readonly tenantId = String(this.ctx.id.name);
  private readonly told = new Map<string, DueWork>();
  private endsNext: "Reset" | "Fault" | null = null;
  private readonly dropLands = Promise.withResolvers<void>();
  private readonly dropEnds = Promise.withResolvers<void>();

  constructor(...[ctx, env]: ConstructorParameters<typeof LiveTenant>) {
    super(ctx, env);
    const CLOCK: Clock = {
      schedule: async ({ tenantId, name, timing, work }) => {
        this.told.set(name, work as DueWork);
        return { tenantId, name, timing, nextAt: timing.kind === "At" ? timing.at : new Date(now).toISOString() };
      },
      cancel: async ({ name }) => {
        this.told.delete(name);
      },
    };
    this.env = { ...env, CLOCK };
    starts.set(this.tenantId, this.started() + 1);
  }

  started(): number {
    return starts.get(this.tenantId) ?? 0;
  }

  runOlderCode(): void {
    olderTenants.add(this.tenantId);
  }

  runDeployedCode(): void {
    olderTenants.delete(this.tenantId);
  }

  endNext(by: "Reset" | "Fault"): void {
    this.endsNext = by;
  }

  override async handle(request: Parameters<LiveTenant["handle"]>[0]): ReturnType<LiveTenant["handle"]> {
    const ends = this.endsNext;
    this.endsNext = null;
    if (ends === "Reset") this.ctx.abort("the platform reset the tenant");
    if (ends === "Fault") throw new Error("the tenant failed");
    if (!olderTenants.has(this.tenantId)) return super.handle(request);
    const answer = await super.handle({ ...request, tenantApiVersion: request.tenantApiVersion + 1 });
    await new Promise((resolve) => setTimeout(resolve, WRITE_CONFIRMED_MS));
    return answer;
  }

  restart(): void {
    this.ctx.abort("the tenant restarted");
  }

  private onNext(
    name: "STORE" | "RELEASES",
    operation: "list" | "delete",
    answer: (keys: string[]) => Promise<void>,
  ): void {
    const { env } = this;
    const once = (keys: string[]): Promise<void> => {
      this.env = env;
      return answer(keys);
    };
    const answering = new Proxy(env[name], {
      get: (bucket, key) => (key === operation ? once : Reflect.get(bucket, key).bind(bucket)),
    });
    this.env = { ...env, [name]: answering };
  }

  refuseBucket(name: "STORE" | "RELEASES", operation: "list" | "delete"): void {
    this.onNext(name, operation, () => Promise.reject(new Error(`${name} refused the ${operation}`)));
  }

  holdDrop(): void {
    this.onNext("RELEASES", "delete", async (keys) => {
      await this.env.RELEASES.delete(keys);
      this.dropLands.resolve();
      await this.dropEnds.promise;
    });
  }

  dropLanded(): Promise<void> {
    return this.dropLands.promise;
  }

  finishDrop(): void {
    this.dropEnds.resolve();
  }

  async ringOf(name: string): Promise<boolean> {
    const work = this.told.get(name);
    if (work === undefined) return false;
    this.told.delete(name);
    await this.due(work, false);
    return true;
  }

  armedAt(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  async ring(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) return;
    await this.ctx.storage.deleteAlarm();
    await this.alarm();
  }
}
