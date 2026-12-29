import type {
  DueWorkSchema,
  HostDoorSchema,
  HostMessageResultSchema,
  HostReportResultSchema,
  JudgementSchema,
  JudgeTurnSchema,
  JudgingFailedSchema,
  NothingToDoSchema,
  OrderUnansweredSchema,
  OutsideCallEndSchema,
  OutsideCallSchema,
  OutsideWorkSchema,
  RecordMetricsSchema,
  VerdictsSchema,
  WakeSubscriptionSchema,
  WorkMessageSchema,
} from "@tumpel/internal";
import type { z } from "zod";
import type { CancelInput, Schedule, ScheduleInput, ScheduleRefused } from "../../clock/src/contract.ts";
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
export type RecordMetrics = z.infer<typeof RecordMetricsSchema>;
export type JudgeTurn = z.infer<typeof JudgeTurnSchema>;
export type Judgement = z.infer<typeof JudgementSchema>;
export type Verdicts = z.infer<typeof VerdictsSchema>;
export type JudgingFailed = z.infer<typeof JudgingFailedSchema>;
export type NothingToDo = z.infer<typeof NothingToDoSchema>;
export type HostDoor = z.infer<typeof HostDoorSchema>;
export type HostReportResult = z.infer<typeof HostReportResultSchema>;
export type HostMessageResult = z.infer<typeof HostMessageResultSchema>;
export type OrderUnanswered = z.infer<typeof OrderUnansweredSchema>;

export interface HostOrders {
  order(hostId: string, order: HostOrder, answerBy: string): Promise<OrderAnswer | OrderUnanswered>;
}

export interface TenantHosts {
  hostFinishes(hostId: string): Promise<boolean>;
  hostListens(hostId: string): Promise<void>;
  hostReported(hostId: string, report: unknown): Promise<HostReportResult>;
  hostSent(hostId: string, signedAt: string, message: unknown): Promise<HostMessageResult>;
}

export interface TenantWork {
  hostDoor(hostId: string, door?: HostDoor): Promise<void>;
  turnReady(hostId: string, ready: TurnReady): Promise<void>;
  wakeSubscription(work: WakeSubscription): Promise<void>;
  outsideCall(work: OutsideWork): Promise<OutsideCall | NothingToDo>;
  outsideCallEnded(ended: OutsideCallEnd): Promise<void>;
  recordMetrics(work: RecordMetrics): Promise<void>;
  judgement(work: JudgeTurn): Promise<Judgement | NothingToDo>;
  judged(judged: Verdicts): Promise<void>;
  judgingFailed(failed: JudgingFailed): Promise<void>;
  due(work: DueWork, dueAt: string, lastTry: boolean): Promise<void>;
}

export interface Clock {
  schedule(input: ScheduleInput): Promise<Schedule | ScheduleRefused>;
  cancel(cancelled: CancelInput): Promise<void>;
}

export const taken = (end: CallEnd): boolean => end.kind === "Answered" && end.status >= 200 && end.status < 300;

export const NOTHING_TO_DO: NothingToDo = { kind: "NothingToDo" };
