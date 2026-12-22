import {
  HostChannel as LiveHostChannel,
  Tenant as LiveTenant,
  TenantMetrics as LiveTenantMetrics,
} from "../src/index.ts";

export * from "../src/index.ts";
export { default } from "../src/index.ts";

let now = Date.UTC(2100, 0);
Date.now = () => now;

export class HostChannel extends LiveHostChannel {
  private hungUp: () => void = () => undefined;
  private readonly hangUp = new Promise<void>((resolve) => {
    this.hungUp = resolve;
  });

  override async webSocketClose(socket: WebSocket): Promise<void> {
    await super.webSocketClose(socket);
    this.hungUp();
  }

  closeHandled(): Promise<void> {
    return this.hangUp;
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

export class Tenant extends LiveTenant {
  async ring(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) return;
    await this.ctx.storage.deleteAlarm();
    await this.alarm();
  }
}
