import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index.ts";
import { tenantApi } from "./tenant-api.ts";

type ArmedTick = { tenantId: string; subscriptionId: string; tickAt: number };

export const subscriptionClockName = (tenantId: string, subscriptionId: string): string =>
  `${tenantId}/${subscriptionId}`;

export class SubscriptionClock extends DurableObject<Env> {
  async arm(tick: ArmedTick): Promise<void> {
    await this.ctx.storage.put("tick", tick);
    await this.ctx.storage.setAlarm(tick.tickAt);
  }

  async disarm(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  async alarm(): Promise<void> {
    const tick = await this.ctx.storage.get<ArmedTick>("tick");
    if (tick === undefined) return;
    const { nextTickAt } = await tenantApi(this.env.TENANT, tick.tenantId).call("tickSubscription", {
      tenantId: tick.tenantId,
      subscriptionId: tick.subscriptionId,
      tickAt: new Date(tick.tickAt).toISOString(),
      now: Date.now(),
    });
    const armed = await this.ctx.storage.get<ArmedTick>("tick");
    if (armed?.tickAt !== tick.tickAt) return;
    if (nextTickAt === null) return this.disarm();
    await this.arm({ ...tick, tickAt: Date.parse(nextTickAt) });
  }
}
