import { DurableObject } from "cloudflare:workers";
import type { OrderUnansweredSchema } from "@tumpel/internal";
import type { z } from "zod";
import { randomToken } from "../../control-plane/src/crypto.ts";
import { within } from "../../control-plane/src/within.ts";

const REPLACED = 4409;

const unanswered = (detail: string): z.infer<typeof OrderUnansweredSchema> => ({ type: "OrderUnanswered", detail });

export class HostOrders extends DurableObject {
  private readonly waiting = new Map<string, (answer: unknown) => void>();

  override async fetch(): Promise<Response> {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    for (const older of this.ctx.getWebSockets())
      older.close(REPLACED, "a newer connection from this host replaced this one");
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async order(_hostId: string, order: unknown, answerBy: string): Promise<unknown> {
    const socket = this.ctx.getWebSockets().find(({ readyState }) => readyState === WebSocket.OPEN);
    if (socket === undefined) return unanswered("the host has no connection for orders now");
    const left = Date.parse(answerBy) - Date.now();
    if (left <= 0) return unanswered("the time for the order had passed before it could go out");
    const orderId = randomToken();
    const answer = Promise.withResolvers<unknown>();
    this.waiting.set(orderId, answer.resolve);
    socket.send(JSON.stringify({ type: "Order", orderId, order }));
    return within(left, "the host", answer.promise)
      .catch(() => unanswered("the host gave no answer in time"))
      .finally(() => this.waiting.delete(orderId));
  }

  override webSocketMessage(_socket: WebSocket, message: string): void {
    const answer: { orderId: string } = JSON.parse(message);
    this.waiting.get(answer.orderId)?.(answer);
  }
}
