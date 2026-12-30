import { DurableObject } from "cloudflare:workers";
import {
  acceptEventSocket,
  answerPings,
  eventCursorExpired,
  followTranscripts,
  pendingEvents,
  readEventSubscription,
  type Subscription,
  sendLines,
  sendReady,
} from "./event-sockets.ts";
import type { Env } from "./index.ts";
import { tenantApi } from "./tenant-api.ts";
import type { ListEventsInput, Listed } from "./tenant-events.ts";
import type { EventLines, LineBatch } from "./turn-transcripts.ts";

export const channelUrl = (subscription: Subscription): string => {
  const url = new URL("https://event-channel/");
  url.searchParams.set("subscription", JSON.stringify(subscription));
  return url.toString();
};

export class EventChannel extends DurableObject<Env> implements EventLines {
  private delivering: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    answerPings(ctx);
  }

  override async fetch(request: Request): Promise<Response> {
    const subscription = readEventSubscription(request);
    const accepted = await this.readEvents(acceptEventSocket(this.ctx, subscription));
    if (accepted.kind === "CursorExpired") return eventCursorExpired(subscription.cursor, accepted.oldestEventId);
    await this.deliver();
    if (!accepted.reset) sendReady(accepted.server);
    return new Response(null, { status: 101, webSocket: accepted.client });
  }

  async wake(): Promise<void> {
    await this.deliver();
  }

  async lines(batch: LineBatch): Promise<void> {
    sendLines(this.ctx.getWebSockets(), batch);
  }

  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    followTranscripts(socket, message);
  }

  override webSocketClose(socket: WebSocket, code: number, reason: string): void {
    socket.close(code, reason);
  }

  private deliver(): Promise<void> {
    const send = (): Promise<void> => this.readEvents(pendingEvents(this.ctx.getWebSockets()));
    this.delivering = this.delivering.then(send, send);
    return this.delivering;
  }

  private async readEvents<Result>(pending: Generator<ListEventsInput, Result, Listed>): Promise<Result> {
    let next = pending.next();
    while (!next.done) {
      const { listed } = await tenantApi(this.env.TENANT, next.value.tenantId).call("listEvents", next.value);
      next = pending.next(listed);
    }
    return next.value;
  }
}
