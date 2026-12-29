import { Tenant as LiveTenant, TenantMetrics as LiveTenantMetrics } from "../src/index.ts";
import { heldClock } from "./held-clock.ts";

export * from "../src/index.ts";
export { default } from "../src/index.ts";

let now = Date.UTC(2100, 0);
Date.now = () => now;

export class TenantMetrics extends LiveTenantMetrics {
  private readonly batches: unknown[] = [];
  private stored: () => void = () => undefined;

  pass(ms: number): number {
    now += ms;
    return now;
  }

  override record(batch: unknown): ReturnType<LiveTenantMetrics["record"]> {
    const recorded = super.record(batch);
    this.batches.push(batch);
    this.stored();
    return recorded;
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

  private onNextDrop(answer: (keys: string[]) => Promise<void>): void {
    const { env } = this;
    const once = (keys: string[]): Promise<void> => {
      this.env = env;
      return answer(keys);
    };
    const RELEASES = new Proxy(env.RELEASES, {
      get: (bucket, key) => (key === "delete" ? once : Reflect.get(bucket, key).bind(bucket)),
    });
    this.env = { ...env, RELEASES };
  }

  refuseDrop(): void {
    this.onNextDrop(() => Promise.reject(new Error("RELEASES refused the delete")));
  }

  holdDrop(): void {
    this.onNextDrop(async (keys) => {
      await this.env.RELEASES.delete(keys);
      this.dropLands.resolve();
      await this.dropEnds.promise;
    });
  }

  refuseTranscripts(): void {
    const { env } = this;
    const DB = new Proxy(env.DB, {
      get: (db, name) => {
        if (name !== "prepare") return Reflect.get(db, name).bind(db);
        return (query: string) => {
          if (!query.includes("turn_transcripts")) return db.prepare(query);
          this.env = env;
          throw new Error("the table of transcripts is overloaded");
        };
      },
    });
    this.env = { ...env, DB };
  }

  dropLanded(): Promise<void> {
    return this.dropLands.promise;
  }

  finishDrop(): void {
    this.dropEnds.resolve();
  }

  ring(): Promise<void> {
    return this.clockOfTest.ringDue((work, dueAt) => this.due(work, dueAt, false));
  }
}
