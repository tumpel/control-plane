import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { test } from "node:test";
import { CloseCode } from "@tumpel/schemas";
import * as control from "./control.ts";
import {
  type BoxOrder,
  CHANNEL_PROTOCOL_NEWEST,
  CHANNEL_PROTOCOL_OLDEST,
  type ControlEnvelope,
  emptyLedger,
  type HostEnvelope,
  type HostMessage,
  helloBytes,
  type Ledger,
  type LedgerStore,
  type PreparedOffer,
  type StoredControlMessage,
  UNNAMED_MODEL_CHANNEL_PROTOCOL,
  UNNAMED_MODEL_GUEST_PROTOCOL,
} from "./protocol.ts";

const NO_TELEMETRY = { instruments: [], samples: [], turns: [] };
const DISK_ROOM = { diskAvailableMib: 50_000, diskFloorMib: 16_384 };
const DISK_FREE = { state: "Reported", ...DISK_ROOM };

const HOST_ID = "host-1";
const USAGE = {
  loadAverage: 0.5,
  memoryAvailableMib: 4096,
  memoryBudgetMib: 4096,
  memoryHeldMib: 0,
  diskBudgetMib: 100000,
  diskHeldMib: 0,
};

const keyPair = (): { publicKey: string; privateKey: KeyObject } => {
  const pair = generateKeyPairSync("ed25519");
  const x = pair.publicKey.export({ format: "jwk" }).x ?? "";
  return { publicKey: Buffer.from(x, "base64url").toString("base64"), privateKey: pair.privateKey };
};

const memoryLedger = <M>(): LedgerStore<M> & { current: Ledger<M> } => {
  const store = {
    current: emptyLedger<M>(),
    load: () => structuredClone(store.current),
    sent: () => store.current.sent,
    save: (ledger: Ledger<M>) => {
      store.current = structuredClone(ledger);
    },
  };
  return store;
};

interface Closed {
  code: number;
  reason: string;
}

const snapshotRequest = (snapshotId: string): Extract<BoxOrder, { type: "SnapshotRequest" }> => ({
  type: "SnapshotRequest",
  snapshotId,
  sessionId: "session-1",
  boxId: "box-1",
  turnId: "turn-1",
  snapshotSeq: 1,
  storageKey: `snapshots/${snapshotId}`,
  uploadUrl: "https://storage.example.test/upload",
  uploadExpiresAt: "2026-11-14T12:00:00+01:00",
  capture: "Work",
});

const turnOffer: StoredControlMessage = {
  type: "TurnOffer",
  turnId: "turn-1",
  sessionId: "session-1",
  boxId: "box-1",
  repository: "https://git.example.test/repo.git",
  harness: "ClaudeCode",
  harnessVersion: "1.0.0",
  model: "claude-test",
  prompt: "hello",
  boxRetention: "Auto",
  turnSeconds: 3600,
  idleSeconds: 900,
};

const snapshotDone = (snapshotId: string): HostMessage => ({
  type: "SnapshotDone",
  snapshotId,
  sizeBytes: 10,
  digest: "a".repeat(64),
});

const frame = (seq: number, ack: number, message: HostMessage): HostEnvelope => ({ type: "Frame", seq, ack, message });

const setup = (revoked = false, newer: Partial<control.MessageVersions> = {}) => {
  const messageVersions: control.MessageVersions = { ...control.CONTROL_MESSAGE_VERSIONS, ...newer };
  const keys = keyPair();
  const ledger = memoryLedger<StoredControlMessage>();
  const peer = { hostId: HOST_ID, publicKey: keys.publicKey, revoked };
  let minted = 0;
  const prepareOffer = async (): Promise<PreparedOffer> => {
    minted += 1;
    return {
      kind: "Ready",
      harnessVersion: "1.0.0",
      credential: {
        credentialHandoverId: `grant-${minted}`,
        expiresAt: "2026-11-14T12:00:00+01:00",
        variables: [{ name: "API_KEY", value: `secret-${minted}` }],
        connectors: [],
      },
      lastLineSeq: 0,
      snapshots: [],
      prebuildLayers: [],
      personaFiles: [],
      tools: [],
      image: {
        kind: "Full",
        imageDigest: "b".repeat(64),
        kernelDigest: "c".repeat(64),
        manifestDigest: "d".repeat(64),
        imageUrl: "https://r2.example.test/image",
        kernelUrl: "https://r2.example.test/kernel",
        manifestUrl: "https://r2.example.test/manifest",
        downloadExpiresAt: "2026-11-14T12:00:00+01:00",
        fetchSeconds: 900,
      },
      gitAuthorName: "Tumpel Agent",
      gitAuthorEmail: "agent@tumpel.invalid",
      personaId: "persona-1",
      personaName: "Builder",
    };
  };

  const connect = () => {
    const sent: ControlEnvelope[] = [];
    const link = {
      sent,
      closed: null as Closed | null,
      events: [] as control.ControlEvent[],
      connection: { phase: "Closed" } as control.ControlConnection,
      context: {
        port: {
          send: (envelope: ControlEnvelope) => {
            if (link.closed === null) sent.push(structuredClone(envelope));
          },
          close: (code: number, reason: string) => {
            link.closed ??= { code, reason };
          },
        },
        host: peer,
        ledger,
        connection: {
          load: (): control.ControlConnection => link.connection,
          save: (connection: control.ControlConnection) => {
            link.connection = connection;
          },
        },
        prepareOffer,
        prepareClaudeSetup: async (stored) => ({
          kind: "Withdrawn",
          message: { type: "ClaudeSetupBoxDiscard", claudeSetupId: stored.claudeSetupId, boxId: stored.boxId },
        }),
        messageVersions,
        admitFrame: () => null,
        now: () => new Date("2026-11-14T10:00:00+00:00"),
      } satisfies control.ControlContext,
      deliver: async (envelope: HostEnvelope) => {
        const received = await control.receive(link.connection, JSON.stringify(envelope), link.context);
        link.connection = received.connection;
        if (received.event.kind === "Welcomed") await control.welcome(null, link.context);
        if (received.event.kind === "Message" && link.connection.phase === "Open")
          link.connection = control.acknowledge(link.connection, received.event.frame.seq, link.context);
        if (received.event.kind !== "None") link.events.push(received.event);
      },
      hello: async (
        privateKey: KeyObject = keys.privateKey,
        protocolVersion: number = CHANNEL_PROTOCOL_OLDEST,
        resendFrom = 1,
        guestProtocol?: { guestProtocolOldest: number; guestProtocolVersion: number },
      ) => {
        const [challenge] = sent;
        assert.equal(challenge?.type, "Challenge");
        await link.deliver({
          type: "Hello",
          hostId: HOST_ID,
          protocolVersion,
          supervisorVersion: "0.1.0",
          signature: sign(null, helloBytes(challenge.nonce, HOST_ID), privateKey).toString("base64"),
          boxCapacity: 8,
          usage: USAGE,
          ...DISK_ROOM,
          heldTurnIds: [],
          resendFrom,
          ...(guestProtocol === undefined ? {} : { guestProtocol }),
          received: ledger.current.unacked[0] === undefined ? ledger.current.sent : ledger.current.unacked[0].seq - 1,
        } as HostEnvelope);
      },
      oldHello: async () => {
        const [challenge] = sent;
        assert.equal(challenge?.type, "Challenge");
        const hello = {
          type: "Hello",
          hostId: HOST_ID,
          protocolVersion: 1,
          supervisorVersion: "0.1.0",
          signature: sign(null, helloBytes(challenge.nonce, HOST_ID), keys.privateKey).toString("base64"),
        };
        const received = await control.receive(link.connection, JSON.stringify(hello), link.context);
        link.connection = received.connection;
      },
    };
    link.connection = control.challenge(link.context.port);
    return link;
  };
  return { connect, ledger, peer, keys };
};

const closure = (link: { closed: Closed | null }): Closed | null => link.closed;

const frames = (sent: ControlEnvelope[]) => sent.filter((envelope) => envelope.type === "Frame");

const acks = (sent: ControlEnvelope[]) => sent.flatMap((envelope) => (envelope.type === "Ack" ? [envelope.seq] : []));

test("the handshake verifies the signed nonce, welcomes the host and carries frames both ways", async () => {
  const channel = setup();
  const link = channel.connect();
  await link.hello();
  assert.equal(link.connection.phase, "Open");
  assert.deepEqual(link.events, [
    {
      kind: "Welcomed",
      boxCapacity: 8,
      usage: USAGE,
      diskFree: DISK_FREE,
      supervisorVersion: "0.1.0",
      protocolVersion: CHANNEL_PROTOCOL_OLDEST,
      channelProtocol: CHANNEL_PROTOCOL_OLDEST,
      channelProtocolOldest: undefined,
      guestProtocol: undefined,
      heldTurnIds: [],
    },
  ]);
  assert.deepEqual(
    link.sent.map((envelope) => envelope.type),
    ["Challenge", "Welcome"],
  );

  await control.send(link.connection, snapshotRequest("snap-1"), link.context);
  assert.deepEqual(frames(link.sent), [{ type: "Frame", seq: 1, ack: 0, message: snapshotRequest("snap-1") }]);
  await link.deliver(frame(1, 1, snapshotDone("snap-1")));
  assert.deepEqual(link.events.at(-1), { kind: "Message", frame: frame(1, 1, snapshotDone("snap-1")) });
  assert.deepEqual(acks(link.sent), [1]);
  assert.equal(link.closed, null);
});

for (const version of [CHANNEL_PROTOCOL_OLDEST - 2, CHANNEL_PROTOCOL_OLDEST - 1]) {
  test(`a Hello on ${version}, below the work snapshots of ${CHANNEL_PROTOCOL_OLDEST}, is refused and the supervisor told to update`, async () => {
    const link = setup().connect();
    await link.hello(undefined, version);
    assert.deepEqual(link.closed, {
      code: CloseCode.UnsupportedVersion,
      reason: `protocol version ${version} is not supported; this control plane speaks ${CHANNEL_PROTOCOL_OLDEST} to ${CHANNEL_PROTOCOL_NEWEST}, update the supervisor`,
    });
    assert.equal(link.connection.phase, "Closed");
  });
}

test("a Hello above the newest channel version this control plane speaks that names no older version it speaks is refused as an unsupported version", async () => {
  const link = setup().connect();
  await link.hello(undefined, CHANNEL_PROTOCOL_NEWEST + 1);
  assert.equal(link.closed?.code, CloseCode.UnsupportedVersion);
  assert.equal(link.connection.phase, "Closed");
});

test("a Hello without the free disk fields is closed as a protocol error", async () => {
  const channel = setup();
  const link = channel.connect();
  const [challenge] = link.sent;
  assert.equal(challenge?.type, "Challenge");
  await link.deliver({
    type: "Hello",
    hostId: HOST_ID,
    protocolVersion: CHANNEL_PROTOCOL_OLDEST,
    supervisorVersion: "0.1.0",
    signature: sign(null, helloBytes(challenge.nonce, HOST_ID), channel.keys.privateKey).toString("base64"),
    boxCapacity: 8,
    usage: USAGE,
    heldTurnIds: [],
    resendFrom: 1,
    received: 0,
  } as HostEnvelope);
  assert.equal(link.closed?.code, CloseCode.ProtocolError);
  assert.match(link.closed?.reason ?? "", /diskAvailableMib/);
});

test("a Hello signed by another key is closed as a bad signature", async () => {
  const link = setup().connect();
  await link.hello(keyPair().privateKey);
  assert.equal(link.closed?.code, CloseCode.BadSignature);
  assert.equal(link.connection.phase, "Closed");
});

test("a Hello on protocol version 1, without the fields later versions added, is refused and the supervisor told to update", async () => {
  const link = setup().connect();
  await link.oldHello();
  assert.equal(link.closed?.code, CloseCode.UnsupportedVersion);
  assert.equal(
    link.closed?.reason,
    `protocol version 1 is not supported; this control plane speaks ${CHANNEL_PROTOCOL_OLDEST} to ${CHANNEL_PROTOCOL_NEWEST}, update the supervisor`,
  );
  assert.equal(link.connection.phase, "Closed");
});

test("a duplicate frame is dropped and a gap closes the connection", async () => {
  const link = setup().connect();
  await link.hello();
  await link.deliver(frame(1, 0, snapshotDone("snap-1")));
  await link.deliver(frame(1, 0, snapshotDone("snap-1")));
  assert.deepEqual(
    link.events.filter((event) => event.kind === "Message"),
    [{ kind: "Message", frame: frame(1, 0, snapshotDone("snap-1")) }],
  );
  assert.equal(link.closed, null);

  await link.deliver(frame(5, 0, snapshotDone("snap-5")));
  const closed = closure(link);
  assert.equal(closed?.code, CloseCode.ProtocolError);
  assert.match(closed?.reason ?? "", /expected seq 2, got 5/);
});

test("a frame whose message no schema reads is refused once in order, and the next frame follows it", async () => {
  const link = setup().connect();
  await link.hello();
  const unread = {
    type: "Frame",
    seq: 1,
    ack: 0,
    message: {
      type: "SupervisorUpdateStep",
      fromSha256: "a".repeat(64),
      toSha256: "b".repeat(64),
      phase: "Swapping",
      at: "2026-11-16T09:30:00+01:00",
    },
  };
  const deliverText = async (text: string) => {
    const received = await control.receive(link.connection, text, link.context);
    link.connection = received.connection;
    if (received.event.kind !== "None") link.events.push(received.event);
  };
  await deliverText(JSON.stringify(unread));
  await deliverText(JSON.stringify(unread));
  await link.deliver(frame(2, 0, snapshotDone("snap-2")));
  assert.equal(link.closed, null);
  const refusals = link.sent.filter((envelope) => envelope.type === "FrameRefused");
  assert.equal(refusals.length, 1);
  assert.equal(refusals[0]?.type === "FrameRefused" && refusals[0].seq, 1);
  assert.match((refusals[0]?.type === "FrameRefused" && refusals[0].reason) || "", /message\.phase/);
  assert.deepEqual(
    link.events.slice(1).map((event) => event.kind),
    ["FrameRefused", "Message"],
  );

  await deliverText(JSON.stringify({ ...unread, seq: 4 }));
  const closed = closure(link);
  assert.equal(closed?.code, CloseCode.ProtocolError);
  assert.match(closed?.reason ?? "", /expected seq 3, got 4/);
});

test("a frame over the host frame bound is refused before it is read, and the next frame follows it", async () => {
  const link = setup().connect();
  await link.hello();
  const line: HostMessage = {
    type: "TurnLines",
    turnId: "turn-1",
    firstLineSeq: 1,
    lines: ["x".repeat(control.MAX_HOST_FRAME_BYTES)],
  };
  const received = await control.receive(link.connection, JSON.stringify(frame(1, 0, line)), link.context);
  link.connection = received.connection;
  assert.equal(received.event.kind, "FrameRefused");
  await link.deliver(frame(2, 0, snapshotDone("snap-2")));
  assert.equal(link.closed, null);
  const refusals = link.sent.filter((envelope) => envelope.type === "FrameRefused");
  assert.equal(refusals[0]?.type === "FrameRefused" && refusals[0].seq, 1);
  assert.match((refusals[0]?.type === "FrameRefused" && refusals[0].reason) || "", /over the 4000000-byte bound/);
  assert.equal(link.events.at(-1)?.kind, "Message");
});

test("a frame and message carrying fields this control plane does not know are read for the fields it knows", async () => {
  const channel = setup();
  const link = channel.connect();
  await link.hello();
  const extended = {
    type: "Frame" as const,
    seq: 1,
    ack: 0,
    priority: "High",
    message: { ...snapshotDone("snap-1"), compressedBytes: 7 },
  };
  await link.deliver(extended);
  assert.equal(link.closed, null);
  assert.deepEqual(link.events.at(-1), { kind: "Message", frame: frame(1, 0, snapshotDone("snap-1")) });
  assert.deepEqual(acks(link.sent), [1]);
});

test("after a reconnect the control plane resends unacked frames, in seq order, without storing a grant", async () => {
  const channel = setup();
  const first = channel.connect();
  await first.hello();
  await control.send(first.connection, turnOffer, first.context);
  await first.deliver(frame(1, 0, snapshotDone("snap-1")));
  const [offered] = frames(first.sent);
  assert.equal(offered?.type === "Frame" && offered.message.type === "TurnOffer" && offered.seq, 1);
  first.closed = { code: 1006, reason: "dropped" };

  await control.send({ phase: "Closed" }, snapshotRequest("snap-2"), first.context);
  assert.equal(JSON.stringify(channel.ledger.current).includes("grant-"), false);
  assert.equal(JSON.stringify(channel.ledger.current).includes("secret-"), false);

  const second = channel.connect();
  await second.hello(undefined, CHANNEL_PROTOCOL_OLDEST, 2);
  const resent = frames(second.sent);
  assert.deepEqual(
    resent.map((envelope) => envelope.type === "Frame" && [envelope.seq, envelope.ack, envelope.message.type]),
    [
      [1, 1, "TurnOffer"],
      [2, 1, "SnapshotRequest"],
    ],
  );

  await second.deliver(frame(2, 2, snapshotDone("snap-2")));
  assert.deepEqual(
    [...first.events, ...second.events].filter((event) => event.kind === "Message"),
    [
      { kind: "Message", frame: frame(1, 0, snapshotDone("snap-1")) },
      { kind: "Message", frame: frame(2, 2, snapshotDone("snap-2")) },
    ],
  );
  assert.equal(second.closed, null);
});

test("an older channel receives an Antigravity withdrawal on both send and replay", async () => {
  const channel = setup();
  const first = channel.connect();
  await first.hello();
  await control.send(first.connection, { ...turnOffer, harness: "Antigravity" }, first.context);

  const reconnected = channel.connect();
  await reconnected.hello();
  for (const link of [first, reconnected]) {
    const [frame] = frames(link.sent);
    assert.deepEqual(frame?.message, { type: "TurnWithdrawn", turnId: turnOffer.turnId });
  }
});

test("an offer without a model reaches only a host whose channel and guest take one", async () => {
  const { model: _model, ...unnamed } = turnOffer as Extract<StoredControlMessage, { type: "TurnOffer" }>;
  const guest = {
    guestProtocolOldest: UNNAMED_MODEL_GUEST_PROTOCOL,
    guestProtocolVersion: UNNAMED_MODEL_GUEST_PROTOCOL,
  };
  const received = async (protocolVersion: number, guestProtocol?: typeof guest) => {
    const link = setup().connect();
    await link.hello(undefined, protocolVersion, 1, guestProtocol);
    await control.send(link.connection, unnamed, link.context);
    return frames(link.sent)[0]?.message.type;
  };
  assert.deepEqual(
    [
      await received(UNNAMED_MODEL_CHANNEL_PROTOCOL, guest),
      await received(UNNAMED_MODEL_CHANNEL_PROTOCOL),
      await received(UNNAMED_MODEL_CHANNEL_PROTOCOL - 1, guest),
    ],
    ["TurnOffer", "TurnWithdrawn", "TurnWithdrawn"],
  );
});

test("a frame whose handling failed stays unacknowledged, so its resend is handled again and the next frame waits for it", async () => {
  const channel = setup();
  const link = channel.connect();
  await link.hello();
  const failed = await control.receive(
    link.connection,
    JSON.stringify(frame(1, 0, snapshotDone("snap-1"))),
    link.context,
  );
  assert.deepEqual(failed.event, { kind: "Message", frame: frame(1, 0, snapshotDone("snap-1")) });
  assert.deepEqual(acks(link.sent), []);

  const resent = await control.receive(
    failed.connection,
    JSON.stringify(frame(1, 0, snapshotDone("snap-1"))),
    link.context,
  );
  assert.deepEqual(resent.event, { kind: "Message", frame: frame(1, 0, snapshotDone("snap-1")) });
  assert.ok(resent.event.kind === "Message" && resent.connection.phase === "Open");
  control.acknowledge(resent.connection, resent.event.frame.seq, link.context);
  assert.deepEqual(acks(link.sent), [1]);
  assert.equal(link.closed, null);
});

test("a frame is stored before its offer is prepared, and a frame sent while an offer is prepared goes out after it in seq order", async () => {
  const channel = setup();
  const link = channel.connect();
  await link.hello();
  let release = (): void => undefined;
  let started = (): void => undefined;
  const preparing = new Promise<void>((resolve) => {
    started = resolve;
  });
  const prepared = link.context.prepareOffer;
  link.context.prepareOffer = async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
      started();
    });
    return prepared();
  };
  const offering = control.send(link.connection, turnOffer, link.context);
  await preparing;
  const claimed = control.send(link.connection, { type: "TurnClaimed", turnId: "turn-0" }, link.context);
  assert.deepEqual(
    channel.ledger.current.unacked.map((unacked) => [unacked.seq, unacked.message.type]),
    [
      [1, "TurnOffer"],
      [2, "TurnClaimed"],
    ],
  );
  assert.deepEqual(frames(link.sent), []);
  release();
  await Promise.all([offering, claimed]);
  assert.deepEqual(
    frames(link.sent).map((envelope) => envelope.type === "Frame" && [envelope.seq, envelope.message.type]),
    [
      [1, "TurnOffer"],
      [2, "TurnClaimed"],
    ],
  );
});

test("a Hello below an unacked frame's version is closed as an unsupported version, and the frames stay for a newer one", async () => {
  const channel = setup(false, { TurnWithdrawn: CHANNEL_PROTOCOL_NEWEST + 1 });
  const offline = channel.connect();
  await control.send({ phase: "Closed" }, snapshotRequest("snap-1"), offline.context);
  await control.send({ phase: "Closed" }, { type: "TurnWithdrawn", turnId: "turn-1" }, offline.context);

  const link = channel.connect();
  await link.hello();
  assert.deepEqual(link.closed, {
    code: CloseCode.UnsupportedVersion,
    reason: `frame 2 carries TurnWithdrawn, which needs protocol version ${CHANNEL_PROTOCOL_NEWEST + 1}; this connection speaks ${CHANNEL_PROTOCOL_OLDEST}, update the supervisor`,
  });
  assert.equal(link.connection.phase, "Closed");
  assert.deepEqual(frames(link.sent), []);
  assert.deepEqual(
    channel.ledger.current.unacked.map((unacked) => unacked.seq),
    [1, 2],
  );
});

test("a live frame newer than the connection's protocol version closes the connection as an unsupported version", async () => {
  const channel = setup(false, { TurnWithdrawn: CHANNEL_PROTOCOL_NEWEST + 1 });
  const link = channel.connect();
  await link.hello();
  await control.send(link.connection, { type: "TurnWithdrawn", turnId: "turn-1" }, link.context);
  assert.equal(link.closed?.code, CloseCode.UnsupportedVersion);
  assert.deepEqual(frames(link.sent), []);
  assert.deepEqual(
    channel.ledger.current.unacked.map((unacked) => unacked.seq),
    [1],
  );
});

test("a connection left open on protocol 55 is closed as an unsupported version on its next frame", async () => {
  const channel = setup();
  const link = channel.connect();
  link.connection = { phase: "Open", protocolVersion: 55, cursor: 0, acked: 0, replayedThrough: 0 };
  await link.deliver(frame(1, 0, snapshotDone("snap-1")));
  assert.deepEqual(link.closed, {
    code: CloseCode.UnsupportedVersion,
    reason: `this connection speaks protocol version 55; this control plane speaks ${CHANNEL_PROTOCOL_OLDEST} to ${CHANNEL_PROTOCOL_NEWEST}, reconnect`,
  });
  assert.equal(link.connection.phase, "Closed");
  assert.deepEqual(
    link.events.filter((event) => event.kind === "Message"),
    [],
  );
});

test("a connection left open on protocol 55 is closed on an oversized frame, not refused", async () => {
  const link = setup().connect();
  link.connection = { phase: "Open", protocolVersion: 55, cursor: 0, acked: 0, replayedThrough: 0 };
  const line: HostMessage = {
    type: "TurnLines",
    turnId: "turn-1",
    firstLineSeq: 1,
    lines: ["x".repeat(control.MAX_HOST_FRAME_BYTES)],
  };
  await link.deliver(frame(1, 0, line));
  assert.equal(link.closed?.code, CloseCode.UnsupportedVersion);
  assert.equal(link.connection.phase, "Closed");
  assert.deepEqual(
    link.sent.filter((envelope) => envelope.type === "FrameRefused"),
    [],
  );
});

test("revoke closes a live connection, and a revoked host's next Hello is closed before any frame", async () => {
  const channel = setup();
  const link = channel.connect();
  await link.hello();
  await control.send({ phase: "Closed" }, snapshotRequest("snap-1"), link.context);
  control.revoke(link.context, "retired");
  assert.equal(link.closed?.code, CloseCode.Revoked);

  channel.peer.revoked = true;
  const before = structuredClone(channel.ledger.current);
  const again = channel.connect();
  await again.hello();
  assert.equal(again.closed?.code, CloseCode.Revoked);
  assert.deepEqual(
    again.sent.map((envelope) => envelope.type),
    ["Challenge"],
  );
  assert.deepEqual(channel.ledger.current, before);
});

test("every heartbeat reports what the host holds", async () => {
  const channel = setup();
  const current = channel.connect();
  await current.hello();
  const beat = (heldTurnIds: string[]) =>
    ({
      type: "Heartbeat",
      sentAt: "2026-11-18T10:00:00+01:00",
      usage: USAGE,
      ...DISK_ROOM,
      heldSessionIds: ["session-1"],
      heldClaudeSetupIds: [],
      heldTurnIds,
      ack: 0,
      telemetry: NO_TELEMETRY,
    }) as HostEnvelope;
  await current.deliver(beat(["turn-1"]));
  await current.deliver(beat([]));
  const reported = (heldTurnIds: string[]) => ({
    kind: "Heartbeat",
    usage: USAGE,
    diskFree: DISK_FREE,
    reportedHealth: "Healthy",
    reportedHealthDetail: undefined,
    heldTurnIds,
    heldSessionIds: ["session-1"],
    heldClaudeSetupIds: [],
    telemetry: NO_TELEMETRY,
  });
  assert.deepEqual(current.events.slice(1), [reported(["turn-1"]), reported([])]);
});

test(`a Hello offering ${CHANNEL_PROTOCOL_OLDEST - 2} to ${CHANNEL_PROTOCOL_OLDEST} is welcomed on ${CHANNEL_PROTOCOL_OLDEST} with its resendFrom as the cursor`, async () => {
  const channel = setup();
  const link = channel.connect();
  const [challenge] = link.sent;
  assert.equal(challenge?.type, "Challenge");
  await link.deliver({
    type: "Hello",
    hostId: HOST_ID,
    protocolVersion: CHANNEL_PROTOCOL_OLDEST,
    channelProtocolOldest: CHANNEL_PROTOCOL_OLDEST - 2,
    supervisorVersion: "0.1.0",
    signature: sign(null, helloBytes(challenge.nonce, HOST_ID), channel.keys.privateKey).toString("base64"),
    boxCapacity: 8,
    usage: USAGE,
    ...DISK_ROOM,
    heldTurnIds: [],
    resendFrom: 4,
    received: 0,
  } as HostEnvelope);
  assert.deepEqual(link.connection, {
    phase: "Open",
    protocolVersion: CHANNEL_PROTOCOL_OLDEST,
    cursor: 3,
    acked: 0,
    replayedThrough: 0,
  });
});

const stored = async () => {
  const channel = setup();
  const link = channel.connect();
  await link.hello(undefined, CHANNEL_PROTOCOL_OLDEST, 3);
  return { channel, link };
};

test("a frame below resendFrom is a duplicate acked again, the next is acked once its effect is stored and its ack ends the wait for outbound frames", async () => {
  const { link } = await stored();
  await link.deliver(frame(2, 0, snapshotDone("snap-2")));
  await link.deliver(frame(3, 0, snapshotDone("snap-3")));
  await link.deliver(frame(3, 0, snapshotDone("snap-3")));
  assert.deepEqual(
    link.events.filter((event) => event.kind === "Message"),
    [{ kind: "Message", frame: frame(3, 0, snapshotDone("snap-3")) }],
  );
  assert.deepEqual(acks(link.sent), [2, 3, 3]);
  await control.send(link.connection, snapshotRequest("snap-4"), link.context);
  assert.deepEqual(frames(link.sent).at(-1), { type: "Frame", seq: 1, ack: 3, message: snapshotRequest("snap-4") });
  await link.deliver(frame(4, 1, snapshotDone("snap-4")));
  assert.deepEqual(control.unackedLedger(link.connection, link.context).unacked, []);
});

test("the ledger names an acknowledged snapshot order until its box gets another order or a Welcome no longer carries it", async () => {
  const channel = setup();
  const link = channel.connect();
  const asked = (): string[] => channel.ledger.current.asked.map(({ snapshotId }) => snapshotId);
  const order = async (message: StoredControlMessage): Promise<string[]> => {
    await control.send(link.connection, message, link.context);
    return asked();
  };
  const welcome = async (orders: BoxOrder[]): Promise<string[]> => {
    const { sent } = channel.ledger.current;
    link.connection = { phase: "Welcoming", protocolVersion: CHANNEL_PROTOCOL_NEWEST, cursor: 0, acked: sent };
    await control.welcome([], link.context, orders);
    return asked();
  };
  const elsewhere = { ...snapshotRequest("snap-2"), boxId: "box-2" };
  assert.deepEqual(await order(snapshotRequest("snap-1")), ["snap-1"]);
  assert.deepEqual(await order(elsewhere), ["snap-1", "snap-2"]);
  assert.deepEqual(await order({ type: "BoxDiscard", sessionId: "session-1", boxId: "box-0" }), ["snap-1", "snap-2"]);
  assert.deepEqual(await welcome([snapshotRequest("snap-1"), elsewhere]), ["snap-1", "snap-2"]);
  assert.deepEqual(await order(turnOffer), ["snap-2"]);
  assert.deepEqual(await welcome([]), []);
});

test("an ack beyond the last sent frame closes the connection, and the frame sent next stays stored", async () => {
  const { channel, link } = await stored();
  await link.deliver(frame(3, 1, snapshotDone("snap-3")));
  assert.equal(link.closed?.code, CloseCode.ProtocolError);
  await control.send(link.connection, snapshotRequest("snap-1"), link.context);
  await control.send(link.connection, snapshotRequest("snap-2"), link.context);
  assert.deepEqual(
    channel.ledger.current.unacked.map((unacked) => unacked.seq),
    [1, 2],
  );
});

test("a Heartbeat ack ends the wait for the outbound frames up to it and carries its telemetry", async () => {
  const { link } = await stored();
  await control.send(link.connection, snapshotRequest("snap-1"), link.context);
  await control.send(link.connection, snapshotRequest("snap-2"), link.context);
  const telemetry = {
    instruments: [],
    samples: [{ metric: "host.load.1m", at: "2026-11-23T10:00:00+01:00", value: 0.5, dimensions: {} }],
    turns: [],
  };
  await link.deliver({
    type: "Heartbeat",
    sentAt: "2026-11-23T10:00:00+01:00",
    usage: USAGE,
    ...DISK_ROOM,
    heldSessionIds: [],
    heldClaudeSetupIds: [],
    heldTurnIds: [],
    ack: 1,
    telemetry,
  } as HostEnvelope);
  assert.deepEqual(
    control.unackedLedger(link.connection, link.context).unacked.map((unacked) => unacked.seq),
    [2],
  );
  assert.deepEqual(link.events.at(-1), {
    kind: "Heartbeat",
    usage: USAGE,
    diskFree: DISK_FREE,
    reportedHealth: "Healthy",
    reportedHealthDetail: undefined,
    heldTurnIds: [],
    heldSessionIds: [],
    heldClaudeSetupIds: [],
    telemetry,
  });
});
