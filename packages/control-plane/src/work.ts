import type {
  HostDoorSchema,
  NothingToDoSchema,
  OutsideCallEndSchema,
  OutsideCallSchema,
  OutsideWorkSchema,
  WakeSubscriptionSchema,
  WorkMessageSchema,
} from "@tumpel/internal";
import type { z } from "zod";

export type WorkMessage = z.infer<typeof WorkMessageSchema>;
export type Work = WorkMessage["work"];
export type WakeSubscription = z.infer<typeof WakeSubscriptionSchema>;
export type OutsideWork = z.infer<typeof OutsideWorkSchema>;
export type CallWebhook = Extract<OutsideWork, { type: "CallWebhook" }>;
export type SendPush = Extract<OutsideWork, { type: "SendPush" }>;
export type OutsideCall = z.infer<typeof OutsideCallSchema>;
export type OutsideCallEnd = z.infer<typeof OutsideCallEndSchema>;
export type CallEnd = OutsideCallEnd["end"];
export type NothingToDo = z.infer<typeof NothingToDoSchema>;
export type HostDoor = z.infer<typeof HostDoorSchema>;

export interface TenantWork {
  hostDoor(hostId: string, door?: HostDoor): Promise<void>;
  wakeSubscription(work: WakeSubscription): Promise<void>;
  outsideCall(work: OutsideWork): Promise<OutsideCall | NothingToDo>;
  outsideCallEnded(ended: OutsideCallEnd): Promise<void>;
}

export const taken = (end: CallEnd): boolean => end.kind === "Answered" && end.status >= 200 && end.status < 300;

export const NOTHING_TO_DO: NothingToDo = { kind: "NothingToDo" };
