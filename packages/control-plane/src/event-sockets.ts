import {
  EventCursorExpiredProblemSchema,
  EventsReadySchema,
  EventsResetSchema,
  TenantEventTypeSchema,
  TranscriptFollowingSchema,
  TranscriptFollowSchema,
  TranscriptFollowSetSchema,
} from "@tumpel/schemas";
import { z } from "zod";
import { compactorOf } from "./compact.ts";
import { json } from "./http.ts";
import { type ListEventsInput, type Listed, type NewTenantEvent, PAGE_SIZE } from "./tenant-events.ts";
import { transcriptBatchFrame } from "./transcript.ts";
import { type LineBatch, readLines } from "./turn-transcripts.ts";

export const SubscriptionSchema = z.object({
  tenantId: z.string(),
  cursor: z.int(),
  events: z.array(TenantEventTypeSchema),
  sessionId: z.string().nullable(),
  triggerId: z.string().nullable().default(null),
  transcripts: z.boolean().default(false),
});
export type Subscription = z.infer<typeof SubscriptionSchema>;

export const EventAttachmentSchema = SubscriptionSchema.extend({
  follows: TranscriptFollowSetSchema.default([]),
});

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

export const answerPings = (ctx: Pick<DurableObjectState, "setWebSocketAutoResponse">): void =>
  ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

export const readEventSubscription = (request: Request): Subscription => {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    throw new Error("the event channel answers WebSocket upgrades only, which the Worker sends");
  }
  return SubscriptionSchema.parse(JSON.parse(new URL(request.url).searchParams.get("subscription") ?? "null"));
};

const matches = (subscription: Subscription, event: NewTenantEvent): boolean =>
  (subscription.events.length === 0 || subscription.events.includes(event.event)) &&
  (subscription.sessionId === null || ("sessionId" in event && event.sessionId === subscription.sessionId)) &&
  (subscription.triggerId === null || ("triggerId" in event && event.triggerId === subscription.triggerId));

export const sendEvent = (socket: WebSocket, message: string): boolean => {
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
): Generator<
  ListEventsInput,
  | { kind: "CursorExpired"; oldestEventId: number }
  | { kind: "Accepted"; client: WebSocket; server: WebSocket; reset: boolean },
  Listed
> {
  const input = {
    tenantId: subscription.tenantId,
    afterEventId: subscription.cursor,
    events: subscription.events,
    sessionId: subscription.sessionId,
    triggerId: subscription.triggerId,
  };
  const listed = yield input;
  const reset = listed.kind === "CursorExpired";
  if (reset && !subscription.transcripts) return { kind: "CursorExpired", oldestEventId: listed.oldestEventId };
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
  } else {
    for (const event of page.events) {
      if (!sendEvent(server, JSON.stringify(event))) break;
    }
  }
  return { kind: "Accepted", client, server, reset };
}

const followOf = (message: string | ArrayBuffer): unknown => {
  try {
    return JSON.parse(String(message));
  } catch {
    return null;
  }
};

export const followTranscripts = (socket: WebSocket, message: string | ArrayBuffer): void => {
  const subscription = EventAttachmentSchema.parse(socket.deserializeAttachment());
  if (!subscription.transcripts) {
    socket.close(1003, "the event channel sends events and takes no messages");
    return;
  }
  const follow = TranscriptFollowSchema.safeParse(followOf(message));
  if (!follow.success) {
    socket.close(1003, "send a valid TranscriptFollow message");
    return;
  }
  const { sessions } = follow.data;
  socket.serializeAttachment({ ...subscription, follows: sessions });
  sendEvent(socket, JSON.stringify(TranscriptFollowingSchema.parse({ event: "TranscriptFollowing", sessions })));
};

export const reconnectFollowers = (sockets: readonly WebSocket[]): void => {
  for (const socket of sockets)
    if (EventAttachmentSchema.parse(socket.deserializeAttachment()).transcripts)
      socket.close(1012, "connect again to follow transcripts");
};

export const sendLines = (
  sockets: readonly WebSocket[],
  { sessionId, turnId, harness, firstLineSeq, lines, storedAt }: LineBatch,
): void => {
  const followers = sockets.flatMap((socket) => {
    if (socket.readyState !== WebSocket.READY_STATE_OPEN) return [];
    const { tenantId, follows } = EventAttachmentSchema.parse(socket.deserializeAttachment());
    return follows
      .filter((follow) => follow.sessionId === sessionId)
      .map(({ compact }) => ({ socket, tenantId, compact }));
  });
  const [first] = followers;
  if (first === undefined) return;
  const { tenantId } = first;
  const createdAt = Date.parse(storedAt);
  const { read } = readLines(
    harness,
    lines.map((text, at) => ({ sessionId, lineSeq: firstLineSeq + at, tenantId, turnId, text, createdAt })),
  );
  const batch = { sessionId, turnId, after: firstLineSeq - 1, lastLineSeq: firstLineSeq - 1 + lines.length };
  for (const compact of compactorOf(harness) === null ? [false] : [false, true]) {
    const following = new Set(followers.filter((each) => each.compact === compact).map(({ socket }) => socket));
    if (following.size === 0) continue;
    const data = JSON.stringify(transcriptBatchFrame(read, compact, batch));
    for (const socket of following) sendEvent(socket, data);
  }
};

export const sendReady = (socket: WebSocket): void => {
  if (socket.readyState !== WebSocket.READY_STATE_OPEN) return;
  const { transcripts, cursor } = EventAttachmentSchema.parse(socket.deserializeAttachment());
  if (transcripts) {
    sendEvent(socket, JSON.stringify(EventsReadySchema.parse({ event: "EventsReady", lastEventId: cursor })));
  }
};

export function* pendingEvents(webSockets: readonly WebSocket[]): Generator<ListEventsInput, void, Listed> {
  const sockets = webSockets.filter((socket) => socket.readyState === WebSocket.READY_STATE_OPEN);
  const subscriptions = sockets.map((socket) => EventAttachmentSchema.parse(socket.deserializeAttachment()));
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
      const { follows } = EventAttachmentSchema.parse(socket.deserializeAttachment());
      socket.serializeAttachment({ ...subscription, follows });
    });
    cursor = listed.page.lastEventId;
    if (listed.page.events.length < PAGE_SIZE) return;
  }
}

export const readEventPages = <Result>(
  pending: Generator<ListEventsInput, Result, Listed>,
  listEvents: (input: ListEventsInput) => Listed,
): Result => {
  let next = pending.next();
  while (!next.done) {
    next = pending.next(listEvents(next.value));
  }
  return next.value;
};

export const deliverEvents = (sockets: readonly WebSocket[], listEvents: (input: ListEventsInput) => Listed): void =>
  readEventPages(pendingEvents(sockets), listEvents);
