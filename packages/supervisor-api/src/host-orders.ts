import { DurableObject } from "cloudflare:workers";
import { LineTurnsSchema, OrderRefusedSchema, OrderTakenSchema, type OrderUnansweredSchema } from "@tumpel/internal";
import { z } from "zod";
import { randomToken } from "../../control-plane/src/crypto.ts";
import { within } from "../../control-plane/src/within.ts";

const OrderAnswerSchema = z.discriminatedUnion("type", [OrderTakenSchema, LineTurnsSchema, OrderRefusedSchema]);

type OrderAnswer = z.infer<typeof OrderAnswerSchema>;
type OrderUnanswered = z.infer<typeof OrderUnansweredSchema>;

const PROTOCOL_ERROR = 4400;
const REPLACED = 4409;

const unanswered = (detail: string): OrderUnanswered => ({ type: "OrderUnanswered", detail });

const parsedJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export class HostOrders extends DurableObject {
  private readonly waiting = new Map<string, (answer: OrderAnswer) => void>();

  override async fetch(): Promise<Response> {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    for (const older of this.ctx.getWebSockets())
      older.close(REPLACED, "a newer connection from this host replaced this one");
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async order(_hostId: string, order: unknown, answerBy: string): Promise<OrderAnswer | OrderUnanswered> {
    const socket = this.ctx.getWebSockets().find(({ readyState }) => readyState === WebSocket.OPEN);
    if (socket === undefined) return unanswered("the host has no connection for orders now");
    const left = Date.parse(answerBy) - Date.now();
    if (left <= 0) return unanswered("the time for the order had passed before it could go out");
    const orderId = randomToken();
    const answer = Promise.withResolvers<OrderAnswer>();
    this.waiting.set(orderId, answer.resolve);
    socket.send(JSON.stringify({ type: "Order", orderId, order }));
    return within(left, "the host", answer.promise)
      .catch(() => unanswered("the host gave no answer in time"))
      .finally(() => this.waiting.delete(orderId));
  }

  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    const answer = OrderAnswerSchema.safeParse(typeof message === "string" ? parsedJson(message) : undefined);
    if (!answer.success) {
      socket.close(PROTOCOL_ERROR, "only OrderTaken, LineTurns and OrderRefused come up here");
      return;
    }
    this.waiting.get(answer.data.orderId)?.(answer.data);
  }
}
