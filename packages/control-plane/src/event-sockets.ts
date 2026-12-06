import { EventCursorExpiredProblemSchema, type EventPageSchema, TenantEventTypeSchema } from "@tumpel/schemas";
import { z } from "zod";
import { json } from "./http.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import type { NewTenantEvent } from "./tenant-events.ts";

export const SubscriptionSchema = z.object({
  tenantId: z.string(),
  cursor: z.int(),
  events: z.array(TenantEventTypeSchema),
  sessionId: z.string().nullable(),
  triggerId: z.string().nullable().default(null),
});
export type Subscription = z.infer<typeof SubscriptionSchema>;

const PAGE_SIZE = 100;
type EventPage = z.infer<typeof EventPageSchema>;
type ListEventsInput = TenantInput<"listEvents">;
type Listed = TenantResult<"listEvents">["listed"];

const matches = (subscription: Subscription, event: NewTenantEvent): boolean =>
  (subscription.events.length === 0 || subscription.events.includes(event.event)) &&
  (subscription.sessionId === null || ("sessionId" in event && event.sessionId === subscription.sessionId)) &&
  (subscription.triggerId === null || ("triggerId" in event && event.triggerId === subscription.triggerId));

export const eventCursorExpired = (afterEventId: number, oldestEventId: number): Response =>
  json(
    EventCursorExpiredProblemSchema.parse({
      code: "EventCursorExpired",
      title: "Event cursor expired",
      detail: `event ${afterEventId} is older than the oldest event kept, ${oldestEventId}; the log keeps 7 days`,
      fix: "Read the current state of what you follow, then read events again without afterEventId",
      oldestEventId,
    }),
    410,
  );

export const acceptEventSocket = (
  ctx: Pick<DurableObjectState, "acceptWebSocket">,
  subscription: Subscription,
  page: EventPage,
): WebSocket => {
  const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
  ctx.acceptWebSocket(server);
  for (const event of page.events) server.send(JSON.stringify(event));
  subscription.cursor = Math.max(subscription.cursor, page.lastEventId);
  server.serializeAttachment(subscription);
  return client;
};

function* pendingEvents(webSockets: readonly WebSocket[]): Generator<ListEventsInput, void, Listed> {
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
      if (subscription === undefined) return;
      for (const event of listed.page.events) {
        if (event.eventId > subscription.cursor && matches(subscription, event)) socket.send(JSON.stringify(event));
      }
      subscription.cursor = Math.max(subscription.cursor, listed.page.lastEventId);
      socket.serializeAttachment(subscription);
    });
    cursor = listed.page.lastEventId;
    if (listed.page.events.length < PAGE_SIZE) return;
  }
}

export const deliverEvents = (
  sockets: readonly WebSocket[],
  listEvents: (input: ListEventsInput) => Listed | Promise<Listed>,
): void | Promise<void> => {
  const pending = pendingEvents(sockets);
  for (let next = pending.next(); !next.done; ) {
    const listed = listEvents(next.value);
    if (listed instanceof Promise) {
      return listed.then(async (first) => {
        for (let next = pending.next(first); !next.done; ) {
          next = pending.next(await listEvents(next.value));
        }
      });
    }
    next = pending.next(listed);
  }
};
