import { createHash, type KeyObject, sign } from "node:crypto";
import { ChannelProtocol, GuestProtocol } from "@tumpel/schemas";
import type { components } from "@tumpel/supervisor-api/paths";
import {
  answerTo,
  type Channel,
  DISK,
  type Dialled,
  DialSocket,
  type HostMessage,
  newInbox,
  newLine,
  type Order,
  type Pushed,
  readyFrom,
  USAGE,
  whenRead,
} from "./channel.ts";

type Standing = components["schemas"]["Tumpel.Channel.HostStanding"];
type Stored =
  | components["schemas"]["Tumpel.Channel.MessageStored"]
  | components["schemas"]["Tumpel.Channel.MessageStoredWithReply"];

export type SignedChannel = Channel & { standing(): Standing };

const REQUEST_CONTEXT = "tumpel-host-request-v1";
const GUEST = { guestProtocolOldest: 1, guestProtocolVersion: GuestProtocol.Version };

export const signedHeaders = (key: KeyObject, method: string, path: string, body = "", signedAt = Date.now()) => {
  const at = new Date(signedAt).toISOString();
  const digest = createHash("sha256").update(body).digest("hex");
  const parts = [REQUEST_CONTEXT, method, path, at, digest].join("\0");
  return { "tumpel-signed-at": at, "tumpel-signature": sign(null, Buffer.from(parts), key).toString("base64") };
};

const orderKey = (order: object): string => {
  const { type, snapshotId, claudeSetupId, boxId } = order as Record<string, string>;
  return `${type} ${snapshotId ?? claudeSetupId ?? boxId}`;
};

export const dialSigned = ({ origin, hostId, key, boxCapacity = 2, line = newLine() }: Dialled): SignedChannel => {
  const { arrive, next } = newInbox(line);
  const carried = new Set<string>();
  const opened = Promise.withResolvers<{ type: "Welcome"; hostId: string; protocolVersion: number }>();
  const closed = Promise.withResolvers<{ code: number; reason: string }>();
  let standing: Standing;
  let socket: WebSocket | undefined;

  const post = async <Answer>(what: "heartbeat" | "messages", sent: object): Promise<Answer> => {
    const path = `/v1/hosts/${hostId}/${what}`;
    const body = JSON.stringify(sent);
    const headers = signedHeaders(key, "POST", path, body);
    const answer = await fetch(new URL(path, origin), { method: "POST", headers, body });
    const text = await answer.text();
    if (!answer.ok) throw new Error(`${what} got ${answer.status}: ${text}`);
    return JSON.parse(text);
  };
  const carry = (order: Pushed): void => {
    if (carried.has(orderKey(order))) return;
    if (!order.type.startsWith("Turn")) carried.add(orderKey(order));
    arrive(order);
  };
  const beat: Channel["beat"] = async (
    { sessionIds, turnIds, claudeSetupIds = [] },
    memoryAvailableMib = USAGE.memoryAvailableMib,
    telemetry = { instruments: [], samples: [], turns: [] },
    health = {},
  ) => {
    standing = await post<Standing>("heartbeat", {
      sentAt: new Date().toISOString(),
      usage: { ...USAGE, memoryAvailableMib },
      heldSessionIds: sessionIds,
      heldTurnIds: turnIds,
      heldClaudeSetupIds: claudeSetupIds,
      telemetry,
      supervisorVersion: "ct-test-host",
      protocolVersion: ChannelProtocol.Version,
      channelProtocolOldest: ChannelProtocol.Oldest,
      guestProtocol: GUEST,
      boxCapacity,
      ...health,
      ...DISK,
    });
    for (const order of standing.openOrders) carry(order as Pushed);
  };
  const send = async (message: HostMessage): Promise<void> => {
    const stored = await post<Stored>("messages", message);
    const again = await post<Stored>("messages", message);
    if (stored.type === "MessageStoredWithReply") arrive(stored.reply);
    else if (again.type === "MessageStoredWithReply") carry(again.reply);
  };
  const open = (): void => {
    const url = new URL(`/v1/hosts/${hostId}/orders`, origin.replace(/^http/, "ws"));
    const orders = new DialSocket(url, { headers: signedHeaders(key, "GET", url.pathname) });
    orders.addEventListener("open", () =>
      opened.resolve({ type: "Welcome", hostId, protocolVersion: ChannelProtocol.Version }),
    );
    orders.addEventListener("error", () => opened.reject(new Error("the connection for orders did not open")));
    orders.addEventListener("close", ({ code, reason }) => closed.resolve({ code, reason }));
    orders.addEventListener("message", (event) => {
      const order: Order = JSON.parse(String(event.data));
      whenRead(line, () => {
        orders.send(JSON.stringify(answerTo(order, line)));
        carry(order.order);
      });
    });
    socket = orders;
  };
  beat({ sessionIds: [], turnIds: [] }).then(open, opened.reject);

  return {
    welcome: opened.promise,
    closed: closed.promise,
    next,
    send,
    ready: (sessionId, boxId) => send(readyFrom(line, sessionId, boxId)),
    beat,
    received: () => 0,
    unacked: () => [],
    resend: () => [],
    close: () => socket?.close(),
    standing: () => standing,
    reopen: open,
  };
};
