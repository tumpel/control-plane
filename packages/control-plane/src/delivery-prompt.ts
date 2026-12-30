import {
  DeliveredEventSchema,
  type StartRefusalCodeSchema,
  TenantEventSchema,
  TurnFailureReasonSchema,
} from "@tumpel/schemas";
import { z } from "zod";
import { storedEvent } from "./bounded-detail.ts";
import type { DeliveredEvent, StoredEvent } from "./tenant-records.ts";
import { FAILURE_ROUTES, type FailureRoute, routedEvent, type TurnFailureReason } from "./turn-failures.ts";

export const DELIVERY_BATCH = 100;
export const DELIVERY_PROMPT_LIMIT = 100000;
const SESSION_ID_MAX = 64;
export const ALWAYS_DELIVERED = ["TurnFailed", "SessionFailed", "SessionAtRest", "TriggerStartRefused"];

type TenantEvent = z.infer<typeof TenantEventSchema>;
type StartRefusalCode = z.infer<typeof StartRefusalCodeSchema>;
type FailureReference = { sessionId: string; reason: TurnFailureReason } & FailureRoute;
type EventReference = FailureReference | { sessionId: string } | { code: StartRefusalCode } | Record<string, never>;

export type DeliveryBatch =
  | { kind: "Batch"; prompt: string; lastEventId: number; events: DeliveredEvent[] }
  | { kind: "Malformed"; cause: string };

const eventReference = (eventId: number, event: string, context: EventReference): string =>
  JSON.stringify({
    eventId,
    event,
    ...context,
    tooLongToInline: `read it in full with GET /v1/events?afterEventId=${eventId - 1}&event=${event}${"sessionId" in context ? `&sessionId=${context.sessionId}` : ""} (tumpel_events_list); it is the first event of the page`,
  });

const failureReference = (sessionId: string, reason: TurnFailureReason): FailureReference => ({
  sessionId,
  reason,
  ...FAILURE_ROUTES[reason],
});

export const WIDEST_REFERENCE = TurnFailureReasonSchema.options
  .map((reason) =>
    eventReference(Number.MAX_SAFE_INTEGER, "TurnFailed", failureReference("x".repeat(SESSION_ID_MAX), reason)),
  )
  .reduce((widest, reference) => (reference.length > widest.length ? reference : widest));

const eventLine = (event: TenantEvent): string => JSON.stringify(routedEvent(event));

export const subscriptionPrompt = (plan: string, goal: string): string =>
  `${plan}\n\nSubscription goal: ${goal}\nCall tumpel_subscription_report with the title of your work item and its tasks when you plan them, and again when one changes. Call tumpel_subscription_complete when the goal holds. End this event turn after dispatching or handling the event; crew work continues in later event turns.`;

export const deliveryPrompt = (plan: string, tenantId: string, events: StoredEvent[]): DeliveryBatch | null => {
  const parsed: TenantEvent[] = [];
  for (const { payload, eventId, createdAt } of events) {
    const event = TenantEventSchema.safeParse({ ...storedEvent(payload), eventId, tenantId, createdAt });
    if (!event.success) {
      return {
        kind: "Malformed",
        cause: `stored event ${eventId} does not match the event schema: ${z.prettifyError(event.error)}`,
      };
    }
    parsed.push(event.data);
  }
  const prefix = new Map<number | string, { line: string; delivered: DeliveredEvent }>();
  let batch: DeliveryBatch | null = null;
  for (const event of parsed) {
    const key =
      event.event === "StartRefused"
        ? event.refusal.code
        : event.event === "CapacityAvailable"
          ? event.event
          : event.eventId;
    prefix.delete(key);
    prefix.set(key, { line: eventLine(event), delivered: DeliveredEventSchema.parse(event) });
    const kept = [...prefix.values()];
    const prompt = `${plan}\n\n${kept.map(({ line }) => line).join("\n")}`;
    if (prompt.length <= DELIVERY_PROMPT_LIMIT)
      batch = { kind: "Batch", prompt, lastEventId: event.eventId, events: kept.map(({ delivered }) => delivered) };
  }
  if (batch !== null) return batch;
  const [first] = parsed;
  if (first === undefined) return null;
  const delivers = { lastEventId: first.eventId, events: [DeliveredEventSchema.parse(first)] };
  if (first.event === "TurnFailed") {
    const routed = `${plan}\n\n${eventReference(first.eventId, first.event, failureReference(first.sessionId, first.reason))}`;
    if (routed.length <= DELIVERY_PROMPT_LIMIT) return { kind: "Batch", prompt: routed, ...delivers };
  }
  const context: EventReference =
    first.event === "StartRefused"
      ? { code: first.refusal.code }
      : "sessionId" in first && first.sessionId !== undefined
        ? { sessionId: first.sessionId }
        : {};
  const prompt = `${plan}\n\n${eventReference(first.eventId, first.event, context)}`;
  if (prompt.length > DELIVERY_PROMPT_LIMIT) {
    throw new Error(`event ${first.eventId} does not fit even by reference after a plan the create check admitted`);
  }
  return { kind: "Batch", prompt, ...delivers };
};
