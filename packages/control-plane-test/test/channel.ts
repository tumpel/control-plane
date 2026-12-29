import { type KeyObject, sign } from "node:crypto";
import type { components } from "@tumpel/openapi/paths";

export type Schemas = components["schemas"];
export type ControlMessage = Schemas["Channel.ControlMessage"];
export type HostMessage = Schemas["Channel.HostMessage"];
type ControlEnvelope = Schemas["Channel.ControlEnvelope"];
type HostEnvelope = Schemas["Channel.HostEnvelope"];
export type Order = Extract<ControlEnvelope, { type: "Order" }>;
type OrderAnswer = Extract<HostEnvelope, { orderId: string }>;
export type Pushed = ControlMessage | Order["order"];

const HELLO_CONTEXT = "tumpel-channel-hello-v1";
export const CHANNEL_VERSION = 64;
export const USAGE = {
  loadAverage: 0.1,
  memoryAvailableMib: 16_384,
  memoryBudgetMib: 16_384,
  memoryHeldMib: 0,
  diskBudgetMib: 200_000,
  diskHeldMib: 0,
};
export const DISK = { diskAvailableMib: 200_000, diskFloorMib: 16_384 };

export type Held = { sessionIds: string[]; turnIds: string[]; claudeSetupIds?: string[] };

export type Health = Pick<Extract<HostEnvelope, { type: "Heartbeat" }>, "health" | "healthDetail">;

type WaitingTurn = Extract<HostMessage, { type: "TurnReady" }>["waiting"][number];

export type HostLine = {
  answers: boolean;
  refusal?: string;
  refusesStops?: boolean;
  beforeRead?: () => Promise<void>;
  turns: Map<string, WaitingTurn & { sessionId: string }>;
};

export const newLine = (): HostLine => ({ answers: true, turns: new Map() });

export const answerTo = ({ orderId, order }: Order, { turns, refusal, refusesStops }: HostLine): OrderAnswer => {
  if (order.type === "LineRead") {
    const waiting = order.turnIds.flatMap((turnId) => turns.get(turnId) ?? []);
    return { type: "LineTurns", orderId, waiting: waiting.map(({ sessionId: _, ...turn }) => turn) };
  }
  if ((order.type === "TurnStart" || order.type === "TurnSteer") && refusal !== undefined)
    return { type: "OrderRefused", orderId, reason: "LineNotStored", detail: refusal };
  if (order.type === "TurnStart") {
    const { turnId, sessionId, prompt, goal } = order;
    turns.set(turnId, { turnId, sessionId, prompt, ...(goal === undefined ? {} : { goal }) });
  }
  if (order.type === "TurnStop" && refusesStops)
    return { type: "OrderRefused", orderId, reason: "NotRunning", detail: "the turn does not run on this host now" };
  if (order.type === "TurnStop") for (const turnId of order.turnIds) turns.delete(turnId);
  return { type: "OrderTaken", orderId };
};

export const whenRead = ({ answers, beforeRead }: HostLine, read: () => void): void => {
  if (!answers) return;
  if (beforeRead === undefined) read();
  else void beforeRead().then(read);
};

export type Channel = {
  welcome: Promise<Extract<ControlEnvelope, { type: "Welcome" }>>;
  closed: Promise<{ code: number; reason: string }>;
  next<T extends Pushed["type"]>(type: T): Promise<Extract<Pushed, { type: T }>>;
  send(message: HostMessage): Promise<void>;
  ready(sessionId: string, boxId?: string): Promise<void>;
  beat(held: Held, memoryAvailableMib?: number, telemetry?: Schemas["MetricBatch"], health?: Health): Promise<void>;
  received(): number;
  unacked(): HostMessage[];
  resend(): Promise<void>[];
  close(): void;
  standing?(): components["schemas"]["Channel.HostStanding"];
  reopen?(): void;
};

export const newInbox = (line: HostLine): Pick<Channel, "next"> & { arrive: (message: Pushed) => void } => {
  const inbox: Pushed[] = [];
  const waiting: { type: string; resolve: (message: Pushed) => void }[] = [];
  return {
    arrive: (message) => {
      if (message.type === "TurnGo") for (const turnId of message.joinedTurnIds) line.turns.delete(turnId);
      if (message.type === "TurnNotWanted") for (const turnId of message.turnIds) line.turns.delete(turnId);
      const waiter = waiting.findIndex(({ type }) => type === message.type);
      if (waiter === -1) inbox.push(message);
      else waiting.splice(waiter, 1)[0]?.resolve(message);
    },
    next: <T extends Pushed["type"]>(type: T) =>
      new Promise<Extract<Pushed, { type: T }>>((resolve) => {
        const matches = (message: Pushed): message is Extract<Pushed, { type: T }> => message.type === type;
        const held = inbox.findIndex(matches);
        const message = held === -1 ? undefined : inbox.splice(held, 1)[0];
        if (message !== undefined && matches(message)) return resolve(message);
        waiting.push({ type, resolve: (arrived) => matches(arrived) && resolve(arrived) });
      }),
  };
};

export const readyFrom = (line: HostLine, sessionId: string, boxId?: string): HostMessage => ({
  type: "TurnReady",
  sessionId,
  ...(boxId === undefined ? {} : { boxId }),
  waiting: [...line.turns.values()]
    .filter((turn) => turn.sessionId === sessionId)
    .map(({ sessionId: _, ...turn }) => turn),
});

export type GuestRange = { guestProtocolOldest: number; guestProtocolVersion: number };

export type Dialled = {
  origin: string;
  hostId: string;
  key: KeyObject;
  guestProtocol?: GuestRange;
  received?: number;
  boxCapacity?: number;
  protocolVersion?: number;
  headers?: Record<string, string>;
  line?: HostLine;
};

export const DialSocket = WebSocket as unknown as new (
  url: URL,
  init: { headers: Record<string, string> },
) => WebSocket;

const helloBytes = (nonce: string, hostId: string): Buffer =>
  Buffer.concat([Buffer.from(HELLO_CONTEXT), Buffer.of(0), Buffer.from(nonce), Buffer.of(0), Buffer.from(hostId)]);

export const dial = ({
  origin,
  hostId,
  key,
  guestProtocol,
  received = 0,
  boxCapacity = 2,
  protocolVersion = CHANNEL_VERSION,
  headers = {},
  line = newLine(),
}: Dialled): Channel => {
  const url = new URL(`/v1/hosts/${hostId}/channel`, origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new DialSocket(url, { headers });
  const welcome = Promise.withResolvers<Extract<ControlEnvelope, { type: "Welcome" }>>();
  const closed = Promise.withResolvers<{ code: number; reason: string }>();
  const { arrive, next } = newInbox(line);
  const beats: PromiseWithResolvers<void>[] = [];
  let cursor = received;
  let sent = 0;
  const unacked = new Map<number, { message: HostMessage; frame: PromiseWithResolvers<void> }>();
  const write = (envelope: HostEnvelope): void => socket.send(JSON.stringify(envelope));
  const send = (message: HostMessage): Promise<void> => {
    sent += 1;
    const frame = Promise.withResolvers<void>();
    unacked.set(sent, { message, frame });
    write({ type: "Frame", seq: sent, ack: cursor, message });
    return frame.promise;
  };

  socket.addEventListener("message", (event) => {
    const envelope: ControlEnvelope = JSON.parse(String(event.data));
    if (envelope.type === "Challenge") {
      write({
        type: "Hello",
        hostId,
        protocolVersion,
        supervisorVersion: "ct-test-host",
        signature: sign(null, helloBytes(envelope.nonce, hostId), key).toString("base64"),
        boxCapacity,
        usage: USAGE,
        heldTurnIds: [],
        resendFrom: 1,
        received,
        ...(guestProtocol === undefined ? {} : { guestProtocol }),
        ...DISK,
      });
      return;
    }
    if (envelope.type === "Welcome") welcome.resolve(envelope);
    if (envelope.type === "Heartbeat") beats.shift()?.resolve();
    if (envelope.type === "Ack") {
      for (const [seq, { frame }] of unacked) {
        if (seq > envelope.seq) continue;
        frame.resolve();
        unacked.delete(seq);
      }
    }
    if (envelope.type === "FrameRefused" || envelope.type === "FrameRateLimited") {
      unacked
        .get(envelope.seq)
        ?.frame.reject(new Error(`the control plane refused frame ${envelope.seq}: ${envelope.reason}`));
    }
    if (envelope.type === "TurnSteer") arrive(envelope);
    if (envelope.type === "Order")
      whenRead(line, () => {
        write(answerTo(envelope, line));
        arrive(envelope.order);
      });
    if (envelope.type !== "Frame") return;
    cursor = envelope.seq;
    arrive(envelope.message);
  });
  socket.addEventListener("close", ({ code, reason }) => closed.resolve({ code, reason }));

  return {
    welcome: welcome.promise,
    closed: closed.promise,
    next,
    send,
    ready: (sessionId, boxId) => send(readyFrom(line, sessionId, boxId)),
    beat: (
      { sessionIds, turnIds, claudeSetupIds = [] },
      memoryAvailableMib = USAGE.memoryAvailableMib,
      telemetry = { instruments: [], samples: [], turns: [] },
      health = {},
    ) => {
      const answered = Promise.withResolvers<void>();
      beats.push(answered);
      write({
        type: "Heartbeat",
        sentAt: new Date().toISOString(),
        usage: { ...USAGE, memoryAvailableMib },
        heldSessionIds: sessionIds,
        heldTurnIds: turnIds,
        heldClaudeSetupIds: claudeSetupIds,
        ack: cursor,
        telemetry,
        ...health,
        ...DISK,
      });
      return answered.promise;
    },
    received: () => cursor,
    unacked: () => [...unacked.values()].map(({ message }) => message),
    resend: () =>
      [...unacked].map(([seq, { message }]) => {
        const frame = Promise.withResolvers<void>();
        unacked.set(seq, { message, frame });
        write({ type: "Frame", seq, ack: cursor, message });
        return frame.promise;
      }),
    close: () => socket.close(),
  };
};
