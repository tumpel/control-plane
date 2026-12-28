import { type KeyObject, sign } from "node:crypto";
import type { components } from "@tumpel/openapi/paths";
import { ChannelProtocol } from "@tumpel/schemas";

type Schemas = components["schemas"];
export type ControlMessage = Schemas["Channel.ControlMessage"];
export type HostMessage = Schemas["Channel.HostMessage"];
type ControlEnvelope = Schemas["Channel.ControlEnvelope"];
type HostEnvelope = Schemas["Channel.HostEnvelope"];
type Pushed = ControlMessage | Extract<ControlEnvelope, { type: "TurnSteer" }>;

const HELLO_CONTEXT = "tumpel-channel-hello-v1";
const USAGE = {
  loadAverage: 0.1,
  memoryAvailableMib: 16_384,
  memoryBudgetMib: 16_384,
  memoryHeldMib: 0,
  diskBudgetMib: 200_000,
  diskHeldMib: 0,
};
const DISK = { diskAvailableMib: 200_000, diskFloorMib: 16_384 };

export type Held = { sessionIds: string[]; turnIds: string[]; claudeSetupIds?: string[] };

export type Health = Pick<Extract<HostEnvelope, { type: "Heartbeat" }>, "health" | "healthDetail">;

export type Channel = {
  welcome: Promise<Extract<ControlEnvelope, { type: "Welcome" }>>;
  closed: Promise<{ code: number; reason: string }>;
  next<T extends Pushed["type"]>(type: T): Promise<Extract<Pushed, { type: T }>>;
  send(message: HostMessage): Promise<void>;
  beat(held: Held, memoryAvailableMib?: number, telemetry?: Schemas["MetricBatch"], health?: Health): Promise<void>;
  received(): number;
  unacked(): HostMessage[];
  resend(): Promise<void>[];
  close(): void;
};

export type GuestRange = { guestProtocolOldest: number; guestProtocolVersion: number };

type Dialled = {
  origin: string;
  hostId: string;
  key: KeyObject;
  guestProtocol?: GuestRange;
  received?: number;
  boxCapacity?: number;
  protocolVersion?: number;
  door?: string | undefined;
};

const DialSocket = WebSocket as unknown as new (url: URL, init: { headers: Record<string, string> }) => WebSocket;

const helloBytes = (nonce: string, hostId: string): Buffer =>
  Buffer.concat([Buffer.from(HELLO_CONTEXT), Buffer.of(0), Buffer.from(nonce), Buffer.of(0), Buffer.from(hostId)]);

export const dial = ({
  origin,
  hostId,
  key,
  guestProtocol,
  received = 0,
  boxCapacity = 2,
  protocolVersion = ChannelProtocol.Version,
  door,
}: Dialled): Channel => {
  const url = new URL(`/v1/hosts/${hostId}/channel`, origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new DialSocket(url, { headers: door === undefined ? {} : { "x-tumpel-door": door } });
  const welcome = Promise.withResolvers<Extract<ControlEnvelope, { type: "Welcome" }>>();
  const closed = Promise.withResolvers<{ code: number; reason: string }>();
  const inbox: Pushed[] = [];
  const waiting: { type: string; resolve: (message: Pushed) => void }[] = [];
  const beats: PromiseWithResolvers<void>[] = [];
  let cursor = received;
  let sent = 0;
  const unacked = new Map<number, { message: HostMessage; frame: PromiseWithResolvers<void> }>();
  const write = (envelope: HostEnvelope): void => socket.send(JSON.stringify(envelope));
  const arrive = (message: Pushed): void => {
    const waiter = waiting.findIndex(({ type }) => type === message.type);
    if (waiter === -1) inbox.push(message);
    else waiting.splice(waiter, 1)[0]?.resolve(message);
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
    if (envelope.type !== "Frame") return;
    cursor = envelope.seq;
    arrive(envelope.message);
  });
  socket.addEventListener("close", ({ code, reason }) => closed.resolve({ code, reason }));

  return {
    welcome: welcome.promise,
    closed: closed.promise,
    next: <T extends Pushed["type"]>(type: T) =>
      new Promise<Extract<Pushed, { type: T }>>((resolve) => {
        const matches = (message: Pushed): message is Extract<Pushed, { type: T }> => message.type === type;
        const held = inbox.findIndex(matches);
        const message = held === -1 ? undefined : inbox.splice(held, 1)[0];
        if (message !== undefined && matches(message)) return resolve(message);
        waiting.push({ type, resolve: (arrived) => matches(arrived) && resolve(arrived) });
      }),
    send: (message) => {
      sent += 1;
      const frame = Promise.withResolvers<void>();
      unacked.set(sent, { message, frame });
      write({ type: "Frame", seq: sent, ack: cursor, message });
      return frame.promise;
    },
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
