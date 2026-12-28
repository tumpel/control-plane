import { DurableObject } from "cloudflare:workers";
import type { CallWebhook, OutsideCallEnd, WorkMessage } from "../../control-plane/src/work.ts";

type Env = { TENANT: DurableObjectNamespace<Tenant>; RECEIVER: string };

export class Tenant extends DurableObject<Env> {
  private readonly ended: OutsideCallEnd[] = [];
  private readonly dead: WorkMessage[] = [];
  private wakes = 0;

  wakeSubscription(): void {
    this.wakes += 1;
    if (this.wakes === 1) throw new Error("the tenant was reset");
  }

  outsideCall({ webhookEndpointId }: CallWebhook) {
    const url = `${this.env.RECEIVER}/${webhookEndpointId}`;
    return { kind: "OutsideCall" as const, url, headers: { "tumpel-event-id": "7" }, body: new Uint8Array([1]) };
  }

  outsideCallEnded(ended: OutsideCallEnd): void {
    this.ended.push(ended);
  }

  bury(message: WorkMessage): void {
    this.dead.push(message);
  }

  seen() {
    return { ended: this.ended, dead: this.dead, wakes: this.wakes };
  }
}

export default {
  async queue({ messages }, env): Promise<void> {
    for (const { body } of messages) await env.TENANT.getByName(body.tenantId).bury(body);
  },
} satisfies ExportedHandler<Env, WorkMessage>;
