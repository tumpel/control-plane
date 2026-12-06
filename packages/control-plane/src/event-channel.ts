import { DurableObject } from "cloudflare:workers";
import {
  acceptEventSocket,
  deliverEvents,
  eventCursorExpired,
  type Subscription,
  SubscriptionSchema,
} from "./event-sockets.ts";
import type { Env } from "./index.ts";
import { tenantApi } from "./tenant-api.ts";

export const channelUrl = (subscription: Subscription): string => {
  const url = new URL("https://event-channel/");
  url.searchParams.set("subscription", JSON.stringify(subscription));
  return url.toString();
};

export class EventChannel extends DurableObject<Env> {
  private delivering: Promise<void> = Promise.resolve();

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      throw new Error("the event channel answers WebSocket upgrades only, which the Worker sends");
    }
    const subscription = SubscriptionSchema.parse(
      JSON.parse(new URL(request.url).searchParams.get("subscription") ?? "null"),
    );
    const { listed } = await tenantApi(this.env.TENANT, subscription.tenantId).call("listEvents", {
      tenantId: subscription.tenantId,
      afterEventId: subscription.cursor,
      events: subscription.events,
      sessionId: subscription.sessionId,
      triggerId: subscription.triggerId,
    });
    if (listed.kind === "CursorExpired") return eventCursorExpired(subscription.cursor, listed.oldestEventId);
    const client = acceptEventSocket(this.ctx, subscription, listed.page);
    await this.deliver();
    return new Response(null, { status: 101, webSocket: client });
  }

  async wake(): Promise<void> {
    await this.deliver();
  }

  override webSocketMessage(socket: WebSocket): void {
    socket.close(1003, "the event channel sends events and takes no messages");
  }

  override webSocketClose(socket: WebSocket, code: number, reason: string): void {
    socket.close(code, reason);
  }

  private deliver(): Promise<void> {
    const send = (): void | Promise<void> =>
      deliverEvents(this.ctx.getWebSockets(), async (input) => {
        const { listed } = await tenantApi(this.env.TENANT, input.tenantId).call("listEvents", input);
        return listed;
      });
    this.delivering = this.delivering.then(send, send);
    return this.delivering;
  }
}
