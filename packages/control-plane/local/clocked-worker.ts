import {
  HostChannel as LiveHostChannel,
  Tenant as LiveTenant,
  TenantMetrics as LiveTenantMetrics,
} from "../src/index.ts";
import { heldClock } from "./held-clock.ts";

export * from "../src/index.ts";
export { default } from "../src/index.ts";

let now = Date.UTC(2100, 0);
Date.now = () => now;

export class HostChannel extends LiveHostChannel {
  pass(ms: number): number {
    now += ms;
    return now;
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
  private endsNext: "Reset" | "Fault" | null = null;
  private readonly dropLands = Promise.withResolvers<void>();
  private readonly dropEnds = Promise.withResolvers<void>();
  private readonly clockOfTest = heldClock(this.tenantId);

  constructor(...[ctx, env]: ConstructorParameters<typeof LiveTenant>) {
    super(ctx, env);
    this.env = { ...env, CLOCK: this.clockOfTest };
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

  armedAt(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  async ring(): Promise<void> {
    for (const { work, dueAt } of this.clockOfTest.takeDue()) await this.due(work, dueAt, false);
    if ((await this.ctx.storage.getAlarm()) === null) return;
    await this.ctx.storage.deleteAlarm();
    await this.alarm();
  }
}
