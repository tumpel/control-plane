import type { KeyObject } from "node:crypto";
import type { components } from "@tumpel/openapi/paths";
import type { components as hostApi } from "@tumpel/supervisor-api/paths";

export type Schemas = components["schemas"];
export type ControlMessage = Schemas["Channel.ControlMessage"];
export type HostMessage = Schemas["Channel.HostMessage"];
type ControlEnvelope = Schemas["Channel.ControlEnvelope"];
type HostEnvelope = Schemas["Channel.HostEnvelope"];
export type Order = Extract<ControlEnvelope, { type: "Order" }>;
type OrderAnswer = Extract<HostEnvelope, { orderId: string }>;
export type Pushed = ControlMessage | Order["order"];
export type Standing = hostApi["schemas"]["Tumpel.Channel.HostStanding"];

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
  reads: number;
  refusal?: string;
  refusesStops?: boolean;
  beforeRead?: (() => Promise<void>) | undefined;
  turns: Map<string, WaitingTurn & { sessionId: string }>;
  boxes: Map<string, string>;
};

export const newLine = (): HostLine => ({ answers: true, reads: 0, turns: new Map(), boxes: new Map() });

export const answerTo = ({ orderId, order }: Order, line: HostLine): OrderAnswer => {
  const { turns, refusal, refusesStops } = line;
  if (order.type === "LineRead") {
    line.reads += 1;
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
  line: HostLine;
  welcome: Promise<void>;
  closed: Promise<{ code: number; reason: string }>;
  next<T extends Pushed["type"]>(type: T): Promise<Extract<Pushed, { type: T }>>;
  send(message: HostMessage): Promise<void>;
  ready(sessionId: string, boxId?: string): Promise<void>;
  beat(held: Held, memoryAvailableMib?: number, telemetry?: Schemas["MetricBatch"], health?: Health): Promise<void>;
  close(): void;
  standing(): Standing;
  reopen(): void;
};

export const newInbox = (line: HostLine): Pick<Channel, "next"> & { arrive: (message: Pushed) => void } => {
  const inbox: Pushed[] = [];
  const waiting: { type: string; resolve: (message: Pushed) => void }[] = [];
  return {
    arrive: (message) => {
      if (message.type === "TurnGo") {
        for (const turnId of message.joinedTurnIds) line.turns.delete(turnId);
        line.boxes.set(message.offer.sessionId, message.offer.boxId);
      }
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

export type Dialled = {
  origin: string;
  hostId: string;
  key: KeyObject;
  guestProtocol?: hostApi["schemas"]["Tumpel.Channel.HostReport"]["guestProtocol"];
  boxCapacity?: number;
  line?: HostLine | undefined;
  held?: Held;
};

export const DialSocket = WebSocket as unknown as new (
  url: URL,
  init: { headers: Record<string, string> },
) => WebSocket;
