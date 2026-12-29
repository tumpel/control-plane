import {
  type BoxHoldSchema,
  type BoxHoldTurnSchema,
  ControlEnvelopeSchema,
  type ControlFrameSchema,
  HelloSchema,
  type HostDiskFreeSchema,
  HostEnvelopeSchema,
  HostFrameSchema,
  HostHeartbeatSchema,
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
import type { SnapshotRequest } from "../tenant-records.ts";

export const CHANNEL_PATH = /^\/v1\/hosts\/(?<hostId>[^/]+)\/channel$/d;

export const HelloVersionSchema = HelloSchema.pick({ type: true, protocolVersion: true, channelProtocolOldest: true });
export { ControlEnvelopeSchema, HostEnvelopeSchema };

export const DISK_FREE_CHANNEL_PROTOCOL = 44;
export const SIZED_SETUP_CHANNEL_PROTOCOL = 45;
export const TOOLS_CHANNEL_PROTOCOL = 49;
export const ANTIGRAVITY_CHANNEL_PROTOCOL = 50;
export const PERSONA_CHANNEL_PROTOCOL = 55;
export const WORK_SNAPSHOT_CHANNEL_PROTOCOL = 57;
export const LIFECYCLE_CHANNEL_PROTOCOL = 58;
export const PREBUILD_CHANNEL_PROTOCOL = 59;
export const UNNAMED_MODEL_CHANNEL_PROTOCOL = 60;
export const RETAINED_DISK_CHANNEL_PROTOCOL = 61;
export const STEER_CHANNEL_PROTOCOL = 63;
export const LINE_CHANNEL_PROTOCOL = 64;
export const SIGNED_CHANNEL_PROTOCOL = 65;
export const ANTIGRAVITY_GUEST_PROTOCOL = 17;
export const PREBUILD_GUEST_PROTOCOL = 22;
export const UNNAMED_MODEL_GUEST_PROTOCOL = 23;
export const CHANNEL_PROTOCOL_OLDEST = WORK_SNAPSHOT_CHANNEL_PROTOCOL;
export const CHANNEL_PROTOCOL_NEWEST = LINE_CHANNEL_PROTOCOL;
export const OrderAnswerSchema = z.discriminatedUnion("type", [OrderTakenSchema, LineTurnsSchema, OrderRefusedSchema]);
const DISK_FREE = { diskAvailableMib: true, diskFloorMib: true } as const;
export const HostEnvelopeBeforeDiskFreeSchema = z.discriminatedUnion("type", [
  HelloSchema.omit(DISK_FREE),
  HostHeartbeatSchema.omit(DISK_FREE),
  HostFrameSchema,
]);

export type HostEnvelope = z.infer<typeof HostEnvelopeSchema> | z.infer<typeof HostEnvelopeBeforeDiskFreeSchema>;
type CurrentEnvelope = z.infer<typeof ControlEnvelopeSchema>;
export type ControlEnvelope = Exclude<CurrentEnvelope, { type: "Frame" }> | Frame<SpokenMessage>;
export type HostOrder = z.infer<typeof HostOrderSchema>;
export type OrderAnswer = z.infer<typeof OrderAnswerSchema>;
export type TurnSteer = Extract<ControlEnvelope, { type: "TurnSteer" }>;
export type BoxHold = z.infer<typeof BoxHoldSchema>;
export type BoxHoldTurn = z.infer<typeof BoxHoldTurnSchema>;
export type Hello = Extract<HostEnvelope, { type: "Hello" }>;
export type HostHeartbeat = Extract<HostEnvelope, { type: "Heartbeat" }>;

export type ReportedUsage = z.infer<typeof HostUsageSchema>;
export type HostDiskFree = z.infer<typeof HostDiskFreeSchema>;

export const diskFreeOf = (report: Hello | HostHeartbeat | SignedReport): HostDiskFree =>
  "diskAvailableMib" in report
    ? { state: "Reported", diskAvailableMib: report.diskAvailableMib, diskFloorMib: report.diskFloorMib }
    : { state: "NotReported" };
export type MetricBatch = z.infer<typeof MetricBatchSchema>;
export type HostReportedHealth = z.infer<typeof HostReportedHealthSchema>;
export type HostFrame = z.infer<typeof HostFrameSchema>;
export type ControlFrame = z.infer<typeof ControlFrameSchema>;
export type HostMessage = HostFrame["message"];
export type ControlMessage = ControlFrame["message"];
export type BoxOrder = Extract<
  ControlMessage,
  { type: "SnapshotRequest" | "TurnCancel" | "BoxTeardown" | "BoxSuspend" | "BoxDiscard" }
>;
export type SignedReport = z.infer<typeof HostReportSchema>;
export type TurnReady = Extract<HostMessage, { type: "TurnReady" }>;
export type TurnLines = Extract<HostMessage, { type: "TurnLines" }>;
export type TurnOffer = Extract<ControlMessage, { type: "TurnOffer" }>;
export type OfferBeforePersona = Omit<TurnOffer, "personaId" | "personaName">;
export type OfferBeforeTools = Omit<OfferBeforePersona, "tools">;
type TurnWithdrawn = Extract<ControlMessage, { type: "TurnWithdrawn" }>;
type FromLine = { joinedTurnIds?: string[] };
type OutOfLine = { notWantedTurnIds?: string[] };
export type PreparedMessage = ControlMessage | (TurnOffer & FromLine) | (TurnWithdrawn & OutOfLine);
export type SpokenMessage = ControlMessage | OfferBeforePersona | OfferBeforeTools;
export type DispatchGrant = TurnOffer["credential"];
export type SnapshotDownload = TurnOffer["snapshots"][number];
export type PrebuildLayerDownload = TurnOffer["prebuildLayers"][number];
export type OfferParts = Pick<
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
export type StoredOffer = Omit<TurnOffer, keyof OfferParts> & FromLine;
export type ClaudeSetupBoxOffer = Extract<ControlMessage, { type: "ClaudeSetupBoxOffer" }>;
export type ClaudeSetupBoxCode = Extract<ControlMessage, { type: "ClaudeSetupBoxCode" }>;
export type StoredClaudeSetupOffer = Pick<ClaudeSetupBoxOffer, "type" | "claudeSetupId" | "boxId">;
export type StoredClaudeSetupCode = Pick<ClaudeSetupBoxCode, "type" | "claudeSetupId" | "boxId">;
export type StoredControlMessage =
  | Exclude<
      ControlMessage,
      {
        type: "TurnOffer" | "TurnWithdrawn" | "TurnGo" | "TurnNotWanted" | "ClaudeSetupBoxOffer" | "ClaudeSetupBoxCode";
      }
    >
  | (TurnWithdrawn & OutOfLine)
  | StoredOffer
  | StoredClaudeSetupOffer
  | StoredClaudeSetupCode;
export type PreparedOffer =
  | ({ kind: "Ready" } & OfferParts & Pick<TurnOffer, "harnessVersion">)
  | { kind: "Withdrawn" };
export type PreparedClaudeSetup =
  | { kind: "Ready"; message: ClaudeSetupBoxOffer | ClaudeSetupBoxCode }
  | { kind: "Withdrawn"; message: Extract<ControlMessage, { type: "ClaudeSetupBoxDiscard" }> };

export interface Port<Out> {
  send(envelope: Out): void;
  close(code: number, reason: string): void;
}

export interface Frame<M> {
  type: "Frame";
  seq: number;
  ack: number;
  message: M;
}

export interface Ledger<M> {
  sent: number;
  unacked: Frame<M>[];
  asked: SnapshotRequest[];
}

export interface LedgerStore<M> {
  load(): Ledger<M>;
  sent(): number;
  save(ledger: Ledger<M>): void;
}

export const emptyLedger = <M>(): Ledger<M> => ({ sent: 0, unacked: [], asked: [] });

const HELLO_CONTEXT = "tumpel-channel-hello-v1";

export const helloBytes = (nonce: string, hostId: string): Uint8Array<ArrayBuffer> => {
  const encoder = new TextEncoder();
  const separator = new Uint8Array([0]);
  const parts = [encoder.encode(HELLO_CONTEXT), separator, encoder.encode(nonce), separator, encoder.encode(hostId)];
  const bytes = new Uint8Array(parts.reduce((length, part) => length + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
};

export const sequence = <M>(ledger: Ledger<M>, message: M, ack: number): { ledger: Ledger<M>; frame: Frame<M> } => {
  const frame: Frame<M> = { type: "Frame", seq: ledger.sent + 1, ack, message };
  return { ledger: { ...ledger, sent: frame.seq, unacked: [...ledger.unacked, frame] }, frame };
};

export type Arrival = { kind: "Next" } | { kind: "Duplicate" } | { kind: "Gap"; expected: number; got: number };

export const arrival = (cursor: number, seq: number): Arrival => {
  if (seq <= cursor) return { kind: "Duplicate" };
  if (seq !== cursor + 1) return { kind: "Gap", expected: cursor + 1, got: seq };
  return { kind: "Next" };
};

export const acked = <M>(ledger: Ledger<M>, ack: number): Ledger<M> => ({
  ...ledger,
  unacked: ledger.unacked.filter((own) => own.seq > ack),
});

export const resend = async <Stored, M>(
  ledger: Ledger<Stored>,
  ack: number,
  restore: (stored: Stored) => Promise<M>,
): Promise<Frame<M>[]> => {
  const frames: Frame<M>[] = [];
  for (const frame of ledger.unacked) {
    frames.push({ ...frame, ack, message: await restore(frame.message) });
  }
  return frames;
};

export const heartbeat = (now: Date): { type: "Heartbeat"; sentAt: string } => ({
  type: "Heartbeat",
  sentAt: now.toISOString(),
});

export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

export const parseEnvelope = <T>(schema: z.ZodType<T>, text: string): Parsed<T> => {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, reason: "the message is not JSON" };
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return { ok: true, value: parsed.data };
  return {
    ok: false,
    reason: `the message matches no channel envelope: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "message"}: ${issue.message}`).join("; ")}`,
  };
};

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export const decodeBase64 = (text: string): Uint8Array<ArrayBuffer> | null =>
  BASE64.test(text) ? Uint8Array.from(atob(text), (char) => char.charCodeAt(0)) : null;

export const encodeBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

export const randomNonce = (): string =>
  encodeBase64(crypto.getRandomValues(new Uint8Array(32)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
