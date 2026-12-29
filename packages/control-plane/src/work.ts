import type {
  DueWorkSchema,
  HostDoorSchema,
  NothingToDoSchema,
  OrderUnansweredSchema,
  OutsideCallEndSchema,
  OutsideCallSchema,
  OutsideWorkSchema,
  ScheduleInputSchema,
  ScheduleKeySchema,
  ScheduleRefusedSchema,
  ScheduleSchema,
  WakeSubscriptionSchema,
  WorkMessageSchema,
} from "@tumpel/internal";
import type { z } from "zod";
import type { HostOrder, OrderAnswer, TurnReady } from "./channel/protocol.ts";

export type WorkMessage = z.infer<typeof WorkMessageSchema>;
export type Work = WorkMessage["work"];
export type DueWork = z.infer<typeof DueWorkSchema>;
export type WakeSubscription = z.infer<typeof WakeSubscriptionSchema>;
export type OutsideWork = z.infer<typeof OutsideWorkSchema>;
export type CallWebhook = Extract<OutsideWork, { type: "CallWebhook" }>;
export type SendPush = Extract<OutsideWork, { type: "SendPush" }>;
export type OutsideCall = z.infer<typeof OutsideCallSchema>;
export type OutsideCallEnd = z.infer<typeof OutsideCallEndSchema>;
export type CallEnd = OutsideCallEnd["end"];
export type NothingToDo = z.infer<typeof NothingToDoSchema>;
export type HostDoor = z.infer<typeof HostDoorSchema>;
export type OrderUnanswered = z.infer<typeof OrderUnansweredSchema>;

export interface HostOrders {
  order(hostId: string, order: HostOrder, answerBy: string): Promise<OrderAnswer | OrderUnanswered>;
}

export interface TenantWork {
  hostDoor(hostId: string, door?: HostDoor): Promise<void>;
  turnReady(hostId: string, ready: TurnReady): Promise<void>;
  wakeSubscription(work: WakeSubscription): Promise<void>;
  outsideCall(work: OutsideWork): Promise<OutsideCall | NothingToDo>;
  outsideCallEnded(ended: OutsideCallEnd): Promise<void>;
  due(work: DueWork, lastTry: boolean): Promise<void>;
}

export interface Clock {
  schedule(
    input: z.infer<typeof ScheduleInputSchema>,
  ): Promise<z.infer<typeof ScheduleSchema> | z.infer<typeof ScheduleRefusedSchema>>;
  cancel(key: z.infer<typeof ScheduleKeySchema>): Promise<void>;
}

export const taken = (end: CallEnd): boolean => end.kind === "Answered" && end.status >= 200 && end.status < 300;

export const NOTHING_TO_DO: NothingToDo = { kind: "NothingToDo" };
