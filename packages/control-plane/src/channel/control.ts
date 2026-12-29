import { ChannelProtocol, CloseCode, HostMessageSchema, StoredHostFrameSchema } from "@tumpel/schemas";
import type { SnapshotRequest } from "../tenant-records.ts";
import {
  ANTIGRAVITY_CHANNEL_PROTOCOL,
  ANTIGRAVITY_GUEST_PROTOCOL,
  acked,
  arrival,
  type BoxHold,
  type BoxOrder,
  CHANNEL_PROTOCOL_NEWEST,
  CHANNEL_PROTOCOL_OLDEST,
  type ControlEnvelope,
  DISK_FREE_CHANNEL_PROTOCOL,
  decodeBase64,
  diskFreeOf,
  type Frame,
  type Hello,
  HelloVersionSchema,
  type HostDiskFree,
  type HostEnvelope,
  HostEnvelopeBeforeDiskFreeSchema,
  HostEnvelopeSchema,
  type HostMessage,
  type HostReportedHealth,
  heartbeat,
  helloBytes,
  type Ledger,
  type LedgerStore,
  LIFECYCLE_CHANNEL_PROTOCOL,
  LINE_CHANNEL_PROTOCOL,
  type MetricBatch,
  PERSONA_CHANNEL_PROTOCOL,
  type Port,
  type PreparedClaudeSetup,
  type PreparedMessage,
  type PreparedOffer,
  parseEnvelope,
  type ReportedUsage,
  randomNonce,
  resend,
  SIZED_SETUP_CHANNEL_PROTOCOL,
  type SpokenMessage,
  type StoredClaudeSetupCode,
  type StoredClaudeSetupOffer,
  type StoredControlMessage,
  type StoredOffer,
  sequence,
  TOOLS_CHANNEL_PROTOCOL,
  type TurnOffer,
  UNNAMED_MODEL_CHANNEL_PROTOCOL,
  UNNAMED_MODEL_GUEST_PROTOCOL,
} from "./protocol.ts";

type Abilities = { antigravity?: boolean; unnamedModel?: boolean };

export type ControlConnection =
  | { phase: "AwaitingHello"; nonce: string }
  | ({ phase: "Welcoming"; protocolVersion: number; cursor: number; acked: number } & Abilities)
  | ({ phase: "Open"; protocolVersion: number; cursor: number; acked: number; replayedThrough: number } & Abilities)
  | { phase: "Closed" };

export type OpenConnection = Extract<ControlConnection, { phase: "Open" }>;

export const HOLDS_CHANNEL_PROTOCOL = 47;

export const MAX_HOST_FRAME_BYTES = 4_000_000;

export type MessageVersions = Record<StoredControlMessage["type"], number>;

export const CONTROL_MESSAGE_VERSIONS: MessageVersions = {
  TurnOffer: ChannelProtocol.Oldest,
  TurnWithdrawn: ChannelProtocol.Oldest,
  TurnClaimed: ChannelProtocol.Oldest,
  TurnCancel: ChannelProtocol.Oldest,
  SnapshotRequest: ChannelProtocol.Oldest,
  SnapshotNotStored: 42,
  RestoreDownloads: ChannelProtocol.Oldest,
  BoxTeardown: ChannelProtocol.Oldest,
  BoxDiscard: ChannelProtocol.Oldest,
  BoxSuspend: 52,
  ClaudeSetupBoxOffer: ChannelProtocol.Oldest,
  ClaudeSetupBoxCode: ChannelProtocol.Oldest,
  ClaudeSetupBoxDiscard: ChannelProtocol.Oldest,
};

export interface ControlHost {
  hostId: string;
  publicKey: string;
  revoked: boolean;
}

export interface ControlContext {
  port: Port<ControlEnvelope>;
  host: ControlHost;
  ledger: LedgerStore<StoredControlMessage>;
  connection: { load(): ControlConnection; save(connection: ControlConnection): void };
  prepareOffer(offer: StoredOffer): Promise<PreparedOffer>;
  prepareClaudeSetup(stored: StoredClaudeSetupOffer | StoredClaudeSetupCode): Promise<PreparedClaudeSetup>;
  messageVersions: MessageVersions;
  admitFrame(type: HostMessage["type"]): FrameRateRefusal | null;
  now(): Date;
}

export interface FrameRateRefusal {
  reason: string;
  framesPerMinute: number;
  retryAfter: Date;
}

export type RefusedFrameType = HostMessage["type"] | "Unknown";

const HOST_MESSAGE_TYPES: ReadonlyMap<string, HostMessage["type"]> = new Map(
  HostMessageSchema.options.map((option) => [option.shape.type.value, option.shape.type.value]),
);

const refusedFrameType = (message: unknown): RefusedFrameType => {
  if (typeof message !== "object" || message === null || !("type" in message) || typeof message.type !== "string") {
    return "Unknown";
  }
  return HOST_MESSAGE_TYPES.get(message.type) ?? "Unknown";
};

export type ControlEvent =
  | { kind: "None" }
  | {
      kind: "Welcomed";
      boxCapacity: number;
      usage: ReportedUsage;
      diskFree: HostDiskFree;
      supervisorVersion: string;
      protocolVersion: number;
      channelProtocol: number;
      channelProtocolOldest: Hello["channelProtocolOldest"];
      guestProtocol: Hello["guestProtocol"];
      heldTurnIds: string[];
    }
  | {
      kind: "Heartbeat";
      usage: ReportedUsage;
      diskFree: HostDiskFree;
      reportedHealth: HostReportedHealth;
      reportedHealthDetail: string | undefined;
      heldTurnIds: string[];
      heldSessionIds: string[];
      heldClaudeSetupIds: string[];
      telemetry: MetricBatch;
    }
  | { kind: "Message"; frame: Frame<HostMessage> }
  | { kind: "FrameRefused"; seq: number; frameType: RefusedFrameType; reason: string }
  | { kind: "FrameRateLimited"; seq: number; frameType: HostMessage["type"]; reason: string }
  | { kind: "Closed"; code: number; reason: string };

export type Welcomed = Extract<ControlEvent, { kind: "Welcomed" }>;

interface Received {
  connection: ControlConnection;
  event: ControlEvent;
}

const CLOSED: ControlConnection = { phase: "Closed" };

export const close = (port: Port<ControlEnvelope>, code: number, reason: string): Received => {
  port.close(code, reason);
  return { connection: CLOSED, event: { kind: "Closed", code, reason } };
};

export const challenge = (port: Port<ControlEnvelope>): ControlConnection => {
  const nonce = randomNonce();
  port.send({ type: "Challenge", nonce });
  return { phase: "AwaitingHello", nonce };
};

const verifies = async (publicKey: string, signature: string, bytes: Uint8Array<ArrayBuffer>): Promise<boolean> => {
  const key = decodeBase64(publicKey);
  const signed = decodeBase64(signature);
  if (key === null || signed === null || key.byteLength !== 32 || signed.byteLength !== 64) return false;
  const imported = await crypto.subtle.importKey("raw", key, { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "Ed25519" }, imported, signed, bytes);
};

export const preparedOffer = (stored: StoredOffer, prepared: PreparedOffer): PreparedMessage => {
  if (prepared.kind === "Withdrawn") return { type: "TurnWithdrawn", turnId: stored.turnId };
  const {
    harnessVersion,
    credential,
    lastLineSeq,
    snapshots,
    prebuildLayers,
    personaFiles,
    tools,
    image,
    gitAuthorName,
    gitAuthorEmail,
    personaId,
    personaName,
  } = prepared;
  return {
    ...stored,
    harnessVersion,
    credential,
    lastLineSeq,
    snapshots,
    prebuildLayers,
    personaFiles,
    tools,
    image,
    gitAuthorName,
    gitAuthorEmail,
    personaId,
    personaName,
  };
};

export const prepare = async (stored: StoredControlMessage, context: ControlContext): Promise<PreparedMessage> => {
  if (stored.type === "ClaudeSetupBoxOffer" || stored.type === "ClaudeSetupBoxCode") {
    return (await context.prepareClaudeSetup(stored)).message;
  }
  if (stored.type !== "TurnOffer") return stored;
  return preparedOffer(stored, await context.prepareOffer(stored));
};

export const spokenAt = (
  message: PreparedMessage,
  connection: OpenConnection | Extract<ControlConnection, { phase: "Welcoming" }>,
): SpokenMessage => {
  const { protocolVersion } = connection;
  if (connection.antigravity !== true) {
    if (message.type === "TurnOffer" && message.harness === "Antigravity")
      return { type: "TurnWithdrawn", turnId: message.turnId };
    if (message.type === "ClaudeSetupBoxOffer" && message.harness === "Antigravity")
      return { type: "ClaudeSetupBoxDiscard", claudeSetupId: message.claudeSetupId, boxId: message.boxId };
  }
  if (message.type === "TurnOffer" && message.model === undefined && connection.unnamedModel !== true)
    return { type: "TurnWithdrawn", turnId: message.turnId };
  const goes = message.type === "TurnOffer" && "joinedTurnIds" in message;
  if ((goes || message.type === "TurnWithdrawn") && protocolVersion < LINE_CHANNEL_PROTOCOL)
    return { type: "TurnWithdrawn", turnId: message.turnId };
  if ("notWantedTurnIds" in message && message.notWantedTurnIds !== undefined)
    return { type: "TurnNotWanted", turnIds: message.notWantedTurnIds };
  if (message.type === "TurnOffer" && protocolVersion >= LIFECYCLE_CHANNEL_PROTOCOL) {
    const {
      boxRetention: _retention,
      idleSeconds: _idle,
      maxIdleSeconds: _maxIdle,
      joinedTurnIds,
      ...offer
    }: TurnOffer & { joinedTurnIds?: string[] } = message;
    return joinedTurnIds === undefined ? offer : { type: "TurnGo", offer, joinedTurnIds };
  }
  if (message.type === "TurnOffer" && protocolVersion < PERSONA_CHANNEL_PROTOCOL) {
    const { personaId: _persona, personaName: _name, ...offer } = message;
    if (protocolVersion >= TOOLS_CHANNEL_PROTOCOL) return offer;
    const { tools: _unspoken, ...beforeTools } = offer;
    return beforeTools;
  }
  return message.type === "ClaudeSetupBoxOffer" &&
    message.boxMemoryMib !== undefined &&
    protocolVersion < SIZED_SETUP_CHANNEL_PROTOCOL
    ? { type: "ClaudeSetupBoxDiscard", claudeSetupId: message.claudeSetupId, boxId: message.boxId }
    : message;
};

const unspoken = (
  protocolVersion: number,
  type: StoredControlMessage["type"],
  seq: number,
  context: ControlContext,
): Received | null => {
  const needed = context.messageVersions[type];
  if (needed <= protocolVersion) return null;
  return close(
    context.port,
    CloseCode.UnsupportedVersion,
    `frame ${seq} carries ${type}, which needs protocol version ${needed}; this connection speaks ${protocolVersion}, update the supervisor`,
  );
};

const boxOrderKey = (message: StoredControlMessage): string | null => {
  if (message.type === "SnapshotRequest") return `${message.type}:${message.snapshotId}`;
  if (message.type === "TurnCancel") return `${message.type}:${message.turnId}`;
  if (message.type === "BoxTeardown" || message.type === "BoxSuspend" || message.type === "BoxDiscard")
    return `${message.type}:${message.boxId}`;
  return null;
};

const askedAfter = (asked: SnapshotRequest[], message: StoredControlMessage): SnapshotRequest[] =>
  "boxId" in message ? asked.filter(({ boxId }) => boxId !== message.boxId) : asked;

const withUnackedAsks = (ledger: Ledger<StoredControlMessage>): Ledger<StoredControlMessage> => {
  const asked = ledger.asked.filter(({ snapshotId }) =>
    ledger.unacked.some(({ message }) => message.type === "SnapshotRequest" && message.snapshotId === snapshotId),
  );
  return asked.length === ledger.asked.length ? ledger : { ...ledger, asked };
};

const sequenceMessage = (
  ledger: Ledger<StoredControlMessage>,
  message: StoredControlMessage,
  cursor: number,
  request?: SnapshotRequest,
): { ledger: Ledger<StoredControlMessage>; frame: Frame<StoredControlMessage> } | null => {
  const key = boxOrderKey(message);
  if (key !== null && ledger.unacked.some((frame) => boxOrderKey(frame.message) === key)) return null;
  if (ledger.asked.some(({ snapshotId }) => snapshotId === request?.snapshotId)) return null;
  const others = askedAfter(ledger.asked, message);
  return sequence({ ...ledger, asked: request === undefined ? others : [...others, request] }, message, cursor);
};

export const unackedLedger = (connection: ControlConnection, context: ControlContext): Ledger<StoredControlMessage> =>
  acked(context.ledger.load(), "acked" in connection ? connection.acked : 0);

const store = (
  message: StoredControlMessage,
  connection: ControlConnection,
  context: ControlContext,
  request?: SnapshotRequest,
): Frame<StoredControlMessage> | null => {
  const ledger = unackedLedger(connection, context);
  const sequenced = sequenceMessage(ledger, message, "cursor" in connection ? connection.cursor : 0, request);
  if (sequenced === null) return null;
  context.ledger.save(sequenced.ledger);
  return sequenced.frame;
};

const ackedThrough = (connection: OpenConnection, ack: number): OpenConnection => ({
  ...connection,
  acked: Math.max(connection.acked, ack),
});

const sending = new WeakMap<LedgerStore<StoredControlMessage>, Promise<void>>();
const replaying = new WeakMap<LedgerStore<StoredControlMessage>, ControlEnvelope[]>();

const inSeqOrder = <T>(context: ControlContext, task: () => Promise<T>): Promise<T> => {
  const turn = (sending.get(context.ledger) ?? Promise.resolve()).then(task);
  sending.set(
    context.ledger,
    turn.then(
      () => undefined,
      () => undefined,
    ),
  );
  return turn;
};

export const send = async (
  connection: ControlConnection,
  message: StoredControlMessage,
  context: ControlContext,
  prepared?: PreparedMessage,
  request?: SnapshotRequest,
): Promise<void> => {
  const frame = store(message, connection, context, request);
  if (frame === null) return;
  if (connection.phase !== "Open" && connection.phase !== "Welcoming") return;
  if (unspoken(connection.protocolVersion, message.type, frame.seq, context) !== null) return;
  return inSeqOrder(context, async () => {
    const spoken = prepared ?? (await prepare(message, context));
    const current = context.connection.load();
    if (current.phase !== "Open" || frame.seq <= current.replayedThrough) return;
    const live = { ...frame, message: spokenAt(spoken, current) };
    const queued = replaying.get(context.ledger);
    if (queued === undefined) context.port.send(live);
    else queued.push(live);
  });
};

export const refuseFrame = (port: Port<ControlEnvelope>, seq: number, reason: string): void =>
  port.send({ type: "FrameRefused", seq, reason });

const refuseOverRate = (
  port: Port<ControlEnvelope>,
  seq: number,
  { reason, framesPerMinute, retryAfter }: FrameRateRefusal,
): void => {
  port.send({ type: "FrameRateLimited", seq, reason, framesPerMinute, retryAfter: retryAfter.toISOString() });
};

export const revoke = (context: ControlContext, reason: string): Received =>
  close(context.port, CloseCode.Revoked, `host ${context.host.hostId} is revoked: ${reason}`);

const hello = async (
  connection: { phase: "AwaitingHello"; nonce: string },
  envelope: Hello,
  channelProtocol: number,
  context: ControlContext,
): Promise<Received> => {
  const signed = helloBytes(connection.nonce, envelope.hostId);
  if (
    envelope.hostId !== context.host.hostId ||
    !(await verifies(context.host.publicKey, envelope.signature, signed))
  ) {
    return close(
      context.port,
      CloseCode.BadSignature,
      `the Hello signature does not verify against the key host ${envelope.hostId} enrolled with; enrol the host again`,
    );
  }
  if (context.host.revoked) return revoke(context, "the tenant revoked this host");
  let ledger = context.ledger.load();
  if (channelProtocol >= HOLDS_CHANNEL_PROTOCOL) {
    const { received } = envelope;
    const lastAck = ledger.unacked[0] === undefined ? ledger.sent : ledger.unacked[0].seq - 1;
    if (received === undefined || received < lastAck || received > ledger.sent)
      return close(
        context.port,
        CloseCode.ProtocolError,
        `Hello must report received between ${lastAck} and ${ledger.sent}; reconnect with the saved channel cursor`,
      );
    ledger = acked(ledger, received);
  }
  for (const frame of ledger.unacked) {
    const refused = unspoken(channelProtocol, frame.message.type, frame.seq, context);
    if (refused !== null) return refused;
  }
  const guest = envelope.guestProtocol;
  const speaks = (channelNeeded: number, guestNeeded: number): boolean =>
    channelProtocol >= channelNeeded &&
    guest !== undefined &&
    guest.guestProtocolOldest <= guestNeeded &&
    guest.guestProtocolVersion >= guestNeeded;
  const antigravity = speaks(ANTIGRAVITY_CHANNEL_PROTOCOL, ANTIGRAVITY_GUEST_PROTOCOL);
  const unnamedModel = speaks(UNNAMED_MODEL_CHANNEL_PROTOCOL, UNNAMED_MODEL_GUEST_PROTOCOL);
  return {
    connection: {
      phase: "Welcoming",
      protocolVersion: channelProtocol,
      cursor: envelope.resendFrom - 1,
      acked: envelope.received ?? 0,
      ...(antigravity ? { antigravity } : {}),
      ...(unnamedModel ? { unnamedModel } : {}),
    },
    event: {
      kind: "Welcomed",
      boxCapacity: envelope.boxCapacity,
      usage: envelope.usage,
      diskFree: diskFreeOf(envelope),
      supervisorVersion: envelope.supervisorVersion,
      protocolVersion: envelope.protocolVersion,
      channelProtocol,
      channelProtocolOldest: envelope.channelProtocolOldest,
      guestProtocol: envelope.guestProtocol,
      heldTurnIds: envelope.heldTurnIds,
    },
  };
};

const replayUnacked = async (
  context: ControlContext,
  backlog: Ledger<StoredControlMessage>,
  connection: Extract<ControlConnection, { phase: "Welcoming" }>,
  queued: ControlEnvelope[],
): Promise<void> => {
  const resent = await resend(backlog, connection.cursor, async (stored) =>
    spokenAt(await prepare(stored, context), connection),
  );
  await inSeqOrder(context, async () => {
    if (replaying.get(context.ledger) !== queued) return;
    replaying.delete(context.ledger);
    if (context.connection.load().phase !== "Open") return;
    for (const frame of [...resent, ...queued]) context.port.send(frame);
  });
};

export const holdsAt = (holds: BoxHold[], protocolVersion: number): BoxHold[] =>
  protocolVersion < LIFECYCLE_CHANNEL_PROTOCOL
    ? holds
    : holds.map(({ boxRetention: _retention, idleSeconds: _idle, ...hold }) => hold);

export const welcome = async (
  holds: BoxHold[] | null,
  context: ControlContext,
  orders: BoxOrder[] = [],
): Promise<void> => {
  const queued: ControlEnvelope[] = [];
  const { backlog, connection } = await inSeqOrder(context, async () => {
    const connection = context.connection.load();
    if (connection.phase !== "Welcoming") throw new Error(`Welcome reached a connection in phase ${connection.phase}`);
    const stored = unackedLedger(connection, context);
    const { protocolVersion, cursor } = connection;
    let ledger = stored;
    for (const order of orders) {
      const sequenced = sequenceMessage(ledger, order, cursor);
      if (sequenced !== null) ledger = sequenced.ledger;
    }
    if (holds !== null) ledger = withUnackedAsks(ledger);
    if (ledger !== stored) context.ledger.save(ledger);
    const welcomed = { type: "Welcome" as const, hostId: context.host.hostId, protocolVersion };
    context.port.send(holds === null ? welcomed : { ...welcomed, holds: holdsAt(holds, protocolVersion) });
    replaying.set(context.ledger, queued);
    context.connection.save({ ...connection, phase: "Open", replayedThrough: ledger.sent });
    return { backlog: ledger, connection };
  });
  await replayUnacked(context, backlog, connection, queued).catch((error: unknown) => {
    if (replaying.get(context.ledger) === queued) replaying.delete(context.ledger);
    context.port.close(CloseCode.ProtocolError, "the control plane failed to resend unacknowledged frames; reconnect");
    throw error;
  });
};

const helloVersion = (connection: ControlConnection, text: string, context: ControlContext): number | Received => {
  if (connection.phase === "Open") return connection.protocolVersion;
  const greeting = parseEnvelope(HelloVersionSchema, text);
  if (!greeting.ok) return CHANNEL_PROTOCOL_NEWEST;
  const { protocolVersion, channelProtocolOldest } = greeting.value;
  const oldest = channelProtocolOldest ?? protocolVersion;
  const negotiated = Math.min(protocolVersion, CHANNEL_PROTOCOL_NEWEST);
  if (negotiated >= Math.max(oldest, CHANNEL_PROTOCOL_OLDEST)) return negotiated;
  return close(
    context.port,
    CloseCode.UnsupportedVersion,
    `${oldest === protocolVersion ? `protocol version ${protocolVersion} is` : `protocol versions ${oldest} to ${protocolVersion} are`} not supported; this control plane speaks ${CHANNEL_PROTOCOL_OLDEST} to ${CHANNEL_PROTOCOL_NEWEST}, update the supervisor`,
  );
};

const gap = (context: ControlContext, expected: number, got: number): Received =>
  close(context.port, CloseCode.ProtocolError, `frame gap: expected seq ${expected}, got ${got}`);

const duplicate = (connection: OpenConnection, seq: number, context: ControlContext): Received => {
  context.port.send({ type: "Ack", seq });
  return { connection, event: { kind: "None" } };
};

const refuse = (connection: OpenConnection, text: string, reason: string, context: ControlContext): Received => {
  const stored = parseEnvelope(StoredHostFrameSchema, text);
  if (!stored.ok) return close(context.port, CloseCode.ProtocolError, reason);
  const { seq, message } = stored.value;
  const arrived = arrival(connection.cursor, seq);
  if (arrived.kind === "Duplicate") return duplicate(connection, seq, context);
  if (arrived.kind === "Gap") return gap(context, arrived.expected, arrived.got);
  refuseFrame(context.port, seq, reason);
  return {
    connection: { ...connection, cursor: seq },
    event: { kind: "FrameRefused", seq, frameType: refusedFrameType(message), reason },
  };
};

export const receive = async (
  connection: ControlConnection,
  text: string,
  context: ControlContext,
): Promise<Received> => {
  if (connection.phase === "Closed") return { connection, event: { kind: "None" } };
  if (connection.phase === "Welcoming") {
    return close(context.port, CloseCode.ProtocolError, "the host sent a message before the control plane's Welcome");
  }
  if (connection.phase === "Open" && connection.protocolVersion < CHANNEL_PROTOCOL_OLDEST) {
    return close(
      context.port,
      CloseCode.UnsupportedVersion,
      `this connection speaks protocol version ${connection.protocolVersion}; this control plane speaks ${CHANNEL_PROTOCOL_OLDEST} to ${CHANNEL_PROTOCOL_NEWEST}, reconnect`,
    );
  }
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes > MAX_HOST_FRAME_BYTES) {
    const reason = `a host frame of ${bytes} bytes is over the ${MAX_HOST_FRAME_BYTES}-byte bound the control plane stores; split the message or shorten its text`;
    if (connection.phase === "Open") return refuse(connection, text, reason, context);
    return close(context.port, CloseCode.ProtocolError, reason);
  }
  const version = helloVersion(connection, text, context);
  if (typeof version !== "number") return version;
  const parsed = parseEnvelope<HostEnvelope>(
    version < DISK_FREE_CHANNEL_PROTOCOL ? HostEnvelopeBeforeDiskFreeSchema : HostEnvelopeSchema,
    text,
  );
  if (!parsed.ok && connection.phase === "Open") return refuse(connection, text, parsed.reason, context);
  if (!parsed.ok) return close(context.port, CloseCode.ProtocolError, parsed.reason);
  const envelope = parsed.value;
  if (connection.phase === "AwaitingHello") {
    if (envelope.type !== "Hello") {
      return close(context.port, CloseCode.ProtocolError, `expected Hello after Challenge, got ${envelope.type}`);
    }
    return hello(connection, envelope, version, context);
  }
  if (envelope.type === "Hello") {
    return close(context.port, CloseCode.ProtocolError, "Hello arrived twice on one connection");
  }
  if (envelope.type === "OrderTaken" || envelope.type === "LineTurns" || envelope.type === "OrderRefused")
    return { connection, event: { kind: "None" } };
  const sent = envelope.ack > connection.acked ? context.ledger.sent() : connection.acked;
  if (envelope.ack > sent) {
    return close(
      context.port,
      CloseCode.ProtocolError,
      `${envelope.type} acknowledges frame ${envelope.ack}, but the control plane sent ${sent}; reconnect with the saved channel cursor`,
    );
  }
  if (envelope.type === "Heartbeat") {
    return {
      connection: ackedThrough(connection, envelope.ack),
      event: {
        kind: "Heartbeat",
        usage: envelope.usage,
        diskFree: diskFreeOf(envelope),
        reportedHealth: envelope.health ?? "Healthy",
        reportedHealthDetail: envelope.healthDetail,
        heldTurnIds: envelope.heldTurnIds,
        heldSessionIds: envelope.heldSessionIds,
        heldClaudeSetupIds: envelope.heldClaudeSetupIds,
        telemetry: envelope.telemetry,
      },
    };
  }
  const { message } = envelope;
  const arrived = arrival(connection.cursor, envelope.seq);
  if (arrived.kind === "Duplicate") return duplicate(connection, envelope.seq, context);
  const overRate = context.admitFrame(message.type);
  if (overRate !== null) {
    refuseOverRate(context.port, envelope.seq, overRate);
    return {
      connection,
      event: { kind: "FrameRateLimited", seq: envelope.seq, frameType: message.type, reason: overRate.reason },
    };
  }
  if (arrived.kind === "Gap") return gap(context, arrived.expected, arrived.got);
  return {
    connection: ackedThrough(connection, envelope.ack),
    event: {
      kind: "Message",
      frame: { type: "Frame", seq: envelope.seq, ack: envelope.ack, message },
    },
  };
};

export const acknowledge = (connection: OpenConnection, seq: number, context: ControlContext): OpenConnection => {
  context.port.send({ type: "Ack", seq });
  return { ...connection, cursor: seq };
};

export const beat = (context: ControlContext): void => context.port.send(heartbeat(context.now()));
