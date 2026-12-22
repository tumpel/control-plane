import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { apiUrl, must } from "@tumpel/control-plane-seed/client";
import type { Run } from "@tumpel/control-plane-seed/run";
import type { components } from "@tumpel/openapi/paths";
import { ChannelProtocol } from "@tumpel/schemas";

type Schemas = components["schemas"];
export type ControlMessage = Schemas["Channel.ControlMessage"];
export type HostMessage = Schemas["Channel.HostMessage"];
type ControlEnvelope = Schemas["Channel.ControlEnvelope"];
type HostEnvelope = Schemas["Channel.HostEnvelope"];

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

export type Held = { sessionIds: string[]; turnIds: string[] };

export type Channel = {
  welcome: Promise<Extract<ControlEnvelope, { type: "Welcome" }>>;
  closed: Promise<{ code: number; reason: string }>;
  next<T extends ControlMessage["type"]>(type: T): Promise<Extract<ControlMessage, { type: T }>>;
  send(message: HostMessage): Promise<void>;
  beat(held: Held, memoryAvailableMib?: number): void;
  close(): void;
};

export type TestHost = { hostId: string; dial(key?: KeyObject, guest?: GuestRange): Channel };
type GuestRange = { guestProtocolOldest: number; guestProtocolVersion: number };

const helloBytes = (nonce: string, hostId: string): Buffer =>
  Buffer.concat([Buffer.from(HELLO_CONTEXT), Buffer.of(0), Buffer.from(nonce), Buffer.of(0), Buffer.from(hostId)]);

const dial = (hostId: string, key: KeyObject, guestProtocol?: GuestRange): Channel => {
  const url = new URL(`/v1/hosts/${hostId}/channel`, apiUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url);
  const welcome = Promise.withResolvers<Extract<ControlEnvelope, { type: "Welcome" }>>();
  const closed = Promise.withResolvers<{ code: number; reason: string }>();
  const inbox: ControlMessage[] = [];
  const waiting: { type: string; resolve: (message: ControlMessage) => void }[] = [];
  let received = 0;
  let sent = 0;
  const unacked = new Map<number, PromiseWithResolvers<void>>();
  const write = (envelope: HostEnvelope): void => socket.send(JSON.stringify(envelope));

  socket.addEventListener("message", (event) => {
    const envelope: ControlEnvelope = JSON.parse(String(event.data));
    if (envelope.type === "Challenge") {
      write({
        type: "Hello",
        hostId,
        protocolVersion: ChannelProtocol.Version,
        supervisorVersion: "ct-test-host",
        signature: sign(null, helloBytes(envelope.nonce, hostId), key).toString("base64"),
        boxCapacity: 2,
        usage: USAGE,
        heldTurnIds: [],
        resendFrom: 1,
        received: 0,
        ...(guestProtocol === undefined ? {} : { guestProtocol }),
        ...DISK,
      });
      return;
    }
    if (envelope.type === "Welcome") welcome.resolve(envelope);
    if (envelope.type === "Ack") {
      for (const [seq, frame] of unacked) {
        if (seq > envelope.seq) continue;
        frame.resolve();
        unacked.delete(seq);
      }
    }
    if (envelope.type === "FrameRefused" || envelope.type === "FrameRateLimited") {
      unacked
        .get(envelope.seq)
        ?.reject(new Error(`the control plane refused frame ${envelope.seq}: ${envelope.reason}`));
    }
    if (envelope.type !== "Frame") return;
    received = envelope.seq;
    const waiter = waiting.findIndex(({ type }) => type === envelope.message.type);
    if (waiter === -1) inbox.push(envelope.message);
    else waiting.splice(waiter, 1)[0]?.resolve(envelope.message);
  });
  socket.addEventListener("close", ({ code, reason }) => closed.resolve({ code, reason }));

  return {
    welcome: welcome.promise,
    closed: closed.promise,
    next: <T extends ControlMessage["type"]>(type: T) =>
      new Promise<Extract<ControlMessage, { type: T }>>((resolve) => {
        const matches = (message: ControlMessage): message is Extract<ControlMessage, { type: T }> =>
          message.type === type;
        const held = inbox.findIndex(matches);
        const message = held === -1 ? undefined : inbox.splice(held, 1)[0];
        if (message !== undefined && matches(message)) return resolve(message);
        waiting.push({ type, resolve: (arrived) => matches(arrived) && resolve(arrived) });
      }),
    send: (message) => {
      sent += 1;
      const frame = Promise.withResolvers<void>();
      unacked.set(sent, frame);
      write({ type: "Frame", seq: sent, ack: received, message });
      return frame.promise;
    },
    beat: ({ sessionIds, turnIds }, memoryAvailableMib = USAGE.memoryAvailableMib) =>
      write({
        type: "Heartbeat",
        sentAt: new Date().toISOString(),
        usage: { ...USAGE, memoryAvailableMib },
        heldSessionIds: sessionIds,
        heldTurnIds: turnIds,
        heldClaudeSetupIds: [],
        ack: received,
        telemetry: { instruments: [], samples: [], turns: [] },
        ...DISK,
      }),
    close: () => socket.close(),
  };
};

export const enrolTestHost = async (run: Run, placement: "Open" | "Paused", name = "host"): Promise<TestHost> => {
  const keys = generateKeyPairSync("ed25519");
  const publicKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
  const { token } = must(
    await run.api.POST("/v1/enrolment-tokens", { body: { expiresInSeconds: 600 } }),
    "POST /v1/enrolment-tokens",
  );
  const { hostId } = must(
    await run.api.POST("/v1/hosts/enrol", {
      body: {
        name: `${run.prefix}${name}`,
        architecture: "Amd64",
        cpuCount: 4,
        memoryBytes: 17_179_869_184,
        publicKey,
        supervisorVersion: "ct-test-host",
        enrolmentToken: token,
      },
    }),
    "POST /v1/hosts/enrol",
  );
  run.ledger.record("Host", hostId);
  if (placement === "Paused") {
    must(
      await run.api.PATCH("/v1/hosts/{hostId}", { params: { path: { hostId } }, body: { placement } }),
      "PATCH /v1/hosts/{hostId}",
    );
  }
  return { hostId, dial: (key = keys.privateKey, guest) => dial(hostId, key, guest) };
};
