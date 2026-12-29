import {
  type BoxHoldSchema,
  type ControlEnvelopeSchema,
  type ControlMessageSchema,
  type HostDiskFreeSchema,
  type HostMessageSchema,
  type HostOrderSchema,
  type HostReportedHealthSchema,
  type HostReportSchema,
  type HostUsageSchema,
  LineTurnsSchema,
  type MetricBatchSchema,
  OrderRefusedSchema,
  OrderTakenSchema,
} from "@tumpel/schemas";
import { z } from "zod";

export const CHANNEL_PATH = /^\/v1\/hosts\/(?<hostId>[^/]+)\/channel$/d;

export const CHANNEL_PROTOCOL_NEWEST = 64;
export const SIGNED_CHANNEL_PROTOCOL = 65;
export const ANTIGRAVITY_GUEST_PROTOCOL = 17;
export const PREBUILD_GUEST_PROTOCOL = 22;
export const UNNAMED_MODEL_GUEST_PROTOCOL = 23;
export const OrderAnswerSchema = z.discriminatedUnion("type", [OrderTakenSchema, LineTurnsSchema, OrderRefusedSchema]);
export type HostOrder = z.infer<typeof HostOrderSchema>;
export type OrderAnswer = z.infer<typeof OrderAnswerSchema>;
export type TurnSteer = Extract<z.infer<typeof ControlEnvelopeSchema>, { type: "TurnSteer" }>;
export type BoxHold = z.infer<typeof BoxHoldSchema>;

export type ReportedUsage = z.infer<typeof HostUsageSchema>;
export type HostDiskFree = z.infer<typeof HostDiskFreeSchema>;

export const diskFreeOf = (report: SignedReport): HostDiskFree =>
  "diskAvailableMib" in report
    ? { state: "Reported", diskAvailableMib: report.diskAvailableMib, diskFloorMib: report.diskFloorMib }
    : { state: "NotReported" };
export type MetricBatch = z.infer<typeof MetricBatchSchema>;
export type HostReportedHealth = z.infer<typeof HostReportedHealthSchema>;
export type HostMessage = z.infer<typeof HostMessageSchema>;
export type ControlMessage = z.infer<typeof ControlMessageSchema>;
export type BoxOrder = Extract<
  ControlMessage,
  { type: "SnapshotRequest" | "TurnCancel" | "BoxTeardown" | "BoxSuspend" | "BoxDiscard" }
>;
export type SignedReport = z.infer<typeof HostReportSchema>;
export type TurnReady = Extract<HostMessage, { type: "TurnReady" }>;
type TurnOffer = Extract<ControlMessage, { type: "TurnOffer" }>;
export type SnapshotDownload = TurnOffer["snapshots"][number];
type OfferParts = Pick<
  TurnOffer,
  | "credential"
  | "lastLineSeq"
  | "snapshots"
  | "prebuildLayers"
  | "personaFiles"
  | "tools"
  | "image"
  | "gitAuthorName"
  | "gitAuthorEmail"
  | "personaId"
  | "personaName"
>;
export type PersonaFileDownload = TurnOffer["personaFiles"][number];
export type DispatchConnector = TurnOffer["credential"]["connectors"][number];
export type BootImage = TurnOffer["image"];
export type StoredOffer = Omit<TurnOffer, keyof OfferParts>;
export type ClaudeSetupBoxOffer = Extract<ControlMessage, { type: "ClaudeSetupBoxOffer" }>;
export type ClaudeSetupBoxCode = Extract<ControlMessage, { type: "ClaudeSetupBoxCode" }>;
export type StoredClaudeSetupOffer = Pick<ClaudeSetupBoxOffer, "type" | "claudeSetupId" | "boxId">;
export type StoredClaudeSetupCode = Pick<ClaudeSetupBoxCode, "type" | "claudeSetupId" | "boxId">;
export type SentMessage =
  | Exclude<ControlMessage, { type: "TurnOffer" | "TurnWithdrawn" | "ClaudeSetupBoxOffer" | "ClaudeSetupBoxCode" }>
  | StoredClaudeSetupOffer
  | StoredClaudeSetupCode;
export type PreparedOffer =
  | ({ kind: "Ready" } & OfferParts & Pick<TurnOffer, "harnessVersion">)
  | { kind: "Withdrawn" };
export type PreparedClaudeSetup =
  | { kind: "Ready"; message: ClaudeSetupBoxOffer | ClaudeSetupBoxCode }
  | { kind: "Withdrawn"; message: Extract<ControlMessage, { type: "ClaudeSetupBoxDiscard" }> };

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export const decodeBase64 = (text: string): Uint8Array<ArrayBuffer> | null =>
  BASE64.test(text) ? Uint8Array.from(atob(text), (char) => char.charCodeAt(0)) : null;

export const encodeBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};
