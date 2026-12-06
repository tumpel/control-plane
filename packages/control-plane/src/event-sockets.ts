import { EventsReadySchema, EventsResetSchema, TenantEventTypeSchema } from "@tumpel/schemas";
import { z } from "zod";
import { type ListEventsInput, type Listed, type NewTenantEvent, PAGE_SIZE } from "./tenant-events.ts";

export const SubscriptionSchema = z.object({
  tenantId: z.string(),
  cursor: z.int(),
  events: z.array(TenantEventTypeSchema),
  sessionId: z.string().nullable(),
  triggerId: z.string().nullable().default(null),
  transcripts: z.boolean().default(false),
});
export type Subscription = z.infer<typeof SubscriptionSchema>;

const matches = (subscription: Subscription, event: NewTenantEvent): boolean =>
  (subscription.events.length === 0 || subscription.events.includes(event.event)) &&
  (subscription.sessionId === null || ("sessionId" in event && event.sessionId === subscription.sessionId)) &&
  (subscription.triggerId === null || ("triggerId" in event && event.triggerId === subscription.triggerId));

const sendEvent = (socket: WebSocket, message: string): boolean => {
  try {
    socket.send(message);
    return true;
  } catch {
    socket.close(1011, "event send failed");
    return false;
  }
};

export function* acceptEventSocket(
  ctx: Pick<DurableObjectState, "acceptWebSocket">,
  subscription: Subscription,
): Generator<ListEventsInput, { oldestEventId: number } | { client: WebSocket; opening?: WebSocket }, Listed> {
  const input = {
    tenantId: subscription.tenantId,
    afterEventId: subscription.cursor,
    events: subscription.events,
    sessionId: subscription.sessionId,
    triggerId: subscription.triggerId,
  };
  const listed = yield input;
  const reset = listed.kind === "CursorExpired";
  if (reset && !subscription.transcripts) return { oldestEventId: listed.oldestEventId };
  const replay = reset ? yield { ...input, afterEventId: null } : listed;
  if (replay.kind === "CursorExpired") throw new Error("the tail of the event log returned an expired cursor");

  const { page } = replay;
  const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
  ctx.acceptWebSocket(server);
  subscription.cursor = reset ? page.lastEventId : Math.max(subscription.cursor, page.lastEventId);
  server.serializeAttachment(subscription);
  if (reset) {
    sendEvent(
      server,
      JSON.stringify(EventsResetSchema.parse({ event: "EventsReset", lastEventId: subscription.cursor })),
    );
    return { client };
  }
  for (const event of page.events) {
    if (!sendEvent(server, JSON.stringify(event))) return { client };
  }
  return { client, opening: server };
}

export function* pendingEvents(
  webSockets: readonly WebSocket[],
  opening?: WebSocket,
): Generator<ListEventsInput, void, Listed> {
  const sockets = webSockets.filter((socket) => socket.readyState === WebSocket.READY_STATE_OPEN);
  const subscriptions = sockets.map((socket) => SubscriptionSchema.parse(socket.deserializeAttachment()));
  const [first] = subscriptions;
  if (first === undefined) return;
  let cursor = Math.min(...subscriptions.map((subscription) => subscription.cursor));
  for (;;) {
    const listed = yield {
      tenantId: first.tenantId,
      afterEventId: cursor,
      events: [],
      sessionId: null,
      triggerId: null,
    };
    if (listed.kind === "CursorExpired") {
      throw new Error(
        `an event channel subscriber of tenant ${first.tenantId} fell behind event ${listed.oldestEventId}, which never happens while each wake moves every cursor to the end`,
      );
    }
    sockets.forEach((socket, index) => {
      const subscription = subscriptions[index];
      if (subscription === undefined || socket.readyState !== WebSocket.READY_STATE_OPEN) return;
      for (const event of listed.page.events) {
        if (event.eventId <= subscription.cursor || !matches(subscription, event)) continue;
        if (!sendEvent(socket, JSON.stringify(event))) return;
      }
      subscription.cursor = Math.max(subscription.cursor, listed.page.lastEventId);
      socket.serializeAttachment(subscription);
    });
    cursor = listed.page.lastEventId;
    if (listed.page.events.length < PAGE_SIZE) break;
  }
  if (opening === undefined || opening.readyState !== WebSocket.READY_STATE_OPEN) return;
  const subscription = subscriptions[sockets.indexOf(opening)];
  if (subscription?.transcripts) {
    sendEvent(
      opening,
      JSON.stringify(EventsReadySchema.parse({ event: "EventsReady", lastEventId: subscription.cursor })),
    );
  }
}

export const deliverEvents = (
  sockets: readonly WebSocket[],
  listEvents: (input: ListEventsInput) => Listed,
  opening?: WebSocket,
): void => {
  const pending = pendingEvents(sockets, opening);
  for (let next = pending.next(); !next.done; ) {
    next = pending.next(listEvents(next.value));
  }
};
