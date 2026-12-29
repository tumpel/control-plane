import { DurableObject } from "cloudflare:workers";
import { HostDoorSchema } from "@tumpel/internal";
import { ChannelProtocol, CloseCode } from "@tumpel/schemas";
import { and, DrizzleQueryError, eq, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { errorOf } from "./backoff.ts";
import * as control from "./channel/control.ts";
import { durableObjectReset, refusal, resendable } from "./channel/failure.ts";
import {
  admitFrame,
  type FrameRate,
  type FramesOfPreviousRelease,
  frameRateAt,
  hasFrameRate,
  signalled,
} from "./channel/frame-rate.ts";
import { HostLedger } from "./channel/ledger.ts";
import type {
  BoxHold,
  BoxOrder,
  ControlEnvelope,
  Frame,
  HostDiskFree,
  HostMessage,
  HostOrder,
  MetricBatch,
  OrderAnswer,
  PreparedMessage,
  StoredControlMessage,
  TurnSteer,
} from "./channel/protocol.ts";
import {
  ANTIGRAVITY_CHANNEL_PROTOCOL,
  LINE_CHANNEL_PROTOCOL,
  OrderAnswerSchema,
  parseEnvelope,
  STEER_CHANNEL_PROTOCOL,
} from "./channel/protocol.ts";
import { passedHard, type SoftLimitPass } from "./client-rate.ts";
import { sha256Hex } from "./crypto.ts";
import { hostChannelProtocols, hostGuestProtocols, hosts } from "./db/central-schema.ts";
import { centralDb, type DurableDb, durableDb } from "./db/client.ts";
import * as hostSchema from "./db/host-schema.ts";
import { migrateDurableObject } from "./durable-migrate";
import { HOST_MIGRATIONS } from "./host-migrations.ts";
import { type OfferSent, supportsAntigravityGuest } from "./hosts";
import { problem } from "./http";
import { newId } from "./id.ts";
import type { Env } from "./index";
import { LIMITS_MAX_AGE_MS, limitsInForce, type RateLimit, readHostLimits } from "./limits.ts";
import { metricSink, operationalIndex, writeOperationalMetric, writeRateRefused } from "./metrics-sink.ts";
import {
  builtInRefusal,
  kindRefusal,
  METRICS_LIMITS,
  metricBatches,
  metricPointsOf,
  metricsOf,
  pointCount,
} from "./metrics-store.ts";
import { DISK_ALLOWANCE_MIB, HOST_PRESSURE_FLOOR_MIB } from "./placement.ts";
import { presenceGraceMs, settingsOf } from "./settings.ts";
import { isSupervisorUpdate } from "./supervisor-updates";
import { type TenantResult, tenantApi } from "./tenant-api.ts";
import type { SnapshotRequest } from "./tenant-records.ts";
import type { HostReply } from "./tenant-sessions";
import { splitTurnMemory } from "./turn-memory-metrics.ts";
import { costTurnIds, stampTurnPoints } from "./turn-metrics.ts";
import { within } from "./within.ts";
import type { HostDoor, HostOrders, OrderUnanswered } from "./work.ts";

const CLOSE_REASON_LIMIT = 120;

type HostRow = typeof hostSchema.host.$inferSelect;

interface ForwardedBeat {
  digest: string;
  diskFree: HostDiskFree;
  repeated: boolean;
}

interface Attachment {
  connection: control.ControlConnection;
  boxCapacity: number | null;
  frames: FramesOfPreviousRelease | FrameRate;
  forwarded: ForwardedBeat | null;
  wakes: number;
  heardAt: number | null;
  wakeDiskAvailableMib?: number;
  tenantId?: string;
  door?: HostDoor;
}

type AttachmentBeforePresence = Omit<Attachment, "forwarded" | "wakes" | "heardAt">;

type Heartbeat = Extract<control.ControlEvent, { kind: "Heartbeat" }>;

type Handled = { kind: "Stored"; reply: HostReply | null } | { kind: "Unstored"; detail: string };

type FrameOutcome = "Stored" | "Refused" | "Unstored" | "Reset";

type FrameRefusalReason = "RateLimited" | "Protocol" | "Tenant";

const boxCapacityOf = (attachment: Attachment): number => {
  if (attachment.boxCapacity === null) throw new Error("a host channel took a Heartbeat on a connection with no Hello");
  return attachment.boxCapacity;
};

const isAttachment = (value: unknown): value is AttachmentBeforePresence & Partial<Attachment> =>
  typeof value === "object" && value !== null && "connection" in value && "boxCapacity" in value && "frames" in value;

const HEARD_AT_KEY = "heardAt";
const DOOR_KEY = "behindSupervisorApi";
const METRIC_KIND_PREFIX = "metricKind:";
const STORAGE_KEYS_PER_CALL = 128;

const STORE_ON_PREVIOUS_CODE = undefined;

const RecordedKindsSchema = z.array(z.object({ metric: z.string(), kind: z.string() }));

const chunksOf = <T>(items: T[]): T[][] =>
  Array.from({ length: Math.ceil(items.length / STORAGE_KEYS_PER_CALL) }, (_, index) =>
    items.slice(index * STORAGE_KEYS_PER_CALL, (index + 1) * STORAGE_KEYS_PER_CALL),
  );

const tenantRelevant = (
  beat: Heartbeat,
  heldTurnIds: string[],
  heldSessionIds: string[],
  boxCapacity: number,
  framesSent: number,
): unknown => [
  framesSent,
  heldTurnIds.toSorted(),
  heldSessionIds.toSorted(),
  beat.heldClaudeSetupIds.toSorted(),
  beat.reportedHealth,
  beat.reportedHealthDetail,
  boxCapacity,
  beat.usage.memoryBudgetMib ?? null,
  beat.usage.memoryHeldMib ?? null,
  beat.usage.diskBudgetMib ?? null,
  beat.usage.diskHeldMib ?? null,
  beat.usage.suspendedDiskMib ?? null,
  beat.usage.memoryAvailableMib < HOST_PRESSURE_FLOOR_MIB,
  beat.diskFree.state === "Reported"
    ? [beat.diskFree.diskFloorMib, beat.diskFree.diskAvailableMib < beat.diskFree.diskFloorMib]
    : beat.diskFree.state,
];

const freeDiskMoved = (forwarded: HostDiskFree, diskFree: HostDiskFree): boolean =>
  forwarded.state === "Reported" &&
  diskFree.state === "Reported" &&
  Math.abs(diskFree.diskAvailableMib - forwarded.diskAvailableMib) >= DISK_ALLOWANCE_MIB;

const nextForward = (
  forwarded: ForwardedBeat | null,
  digest: string,
  diskFree: HostDiskFree,
  diskRose: boolean,
): ForwardedBeat | null => {
  if (diskRose || forwarded === null || forwarded.digest !== digest || freeDiskMoved(forwarded.diskFree, diskFree))
    return { digest, diskFree, repeated: false };
  if (!forwarded.repeated) return { digest, diskFree, repeated: true };
  return null;
};

const reachedWakeDisk = (wakeDiskAvailableMib: number | undefined, diskFree: HostDiskFree): boolean =>
  wakeDiskAvailableMib !== undefined &&
  diskFree.state === "Reported" &&
  diskFree.diskAvailableMib >= wakeDiskAvailableMib;

const unackedOffers = ({ unacked }: ReturnType<typeof control.unackedLedger>) =>
  unacked.flatMap(({ message }) => (message.type === "TurnOffer" ? [message] : []));

const goingOffers = (ledger: ReturnType<typeof control.unackedLedger>) =>
  unackedOffers(ledger).filter(({ joinedTurnIds }) => joinedTurnIds !== undefined);

const unanswered = (detail: string): OrderUnanswered => ({ type: "OrderUnanswered", detail });

export class HostChannel extends DurableObject<Env> implements HostOrders {
  private tenantId: string | undefined;
  private readonly orders = new Map<string, (answer: OrderAnswer) => void>();
  private inbound: Promise<void> = Promise.resolve();
  private recording: Promise<void> = Promise.resolve();
  private readonly db: DurableDb<typeof hostSchema>;
  private readonly ledger: HostLedger;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = durableDb(ctx.storage, hostSchema);
    this.ledger = new HostLedger(this.db);
    void ctx.blockConcurrencyWhile(async () => {
      await migrateDurableObject(ctx.storage, HOST_MIGRATIONS);
    });
  }

  register(hostId: string, publicKey: string): void {
    this.db.insert(hostSchema.host).values({ hostId, publicKey, revoked: 0 }).onConflictDoNothing().run();
  }

  raiseWake(): boolean {
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = this.attachment(socket);
      socket.serializeAttachment({ ...attachment, wakes: attachment.wakes + 1, forwarded: null });
    }
    return !this.revokedMark() && this.openSocket() !== undefined;
  }

  async revoke(reason: string): Promise<void> {
    const host = this.host();
    if (host === null) throw new Error("revoke reached a host object that was never registered");
    this.db.update(hostSchema.host).set({ revoked: 1 }).run();
    for (const socket of this.ctx.getWebSockets()) {
      control.revoke(this.context(socket, { ...host, revoked: 1 }, null), reason);
    }
    await this.ctx.storage.deleteAlarm();
    await this.inbound;
  }

  releasePublished(releaseVersion: string): void {
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.READY_STATE_OPEN) continue;
      const attachment = this.attachment(socket);
      if (attachment.connection.phase !== "Open") continue;
      this.port(socket).send({ type: "ReleasePublished", releaseVersion });
      socket.serializeAttachment(attachment);
    }
  }

  steer(steers: TurnSteer[]): void {
    const socket = this.openSocket();
    if (socket === undefined) return;
    const { connection } = this.attachment(socket);
    if (connection.phase !== "Open" || connection.protocolVersion < STEER_CHANNEL_PROTOCOL) return;
    for (const steer of steers) this.port(socket).send(steer);
  }

  async order(_hostId: string, order: HostOrder, answerBy: string): Promise<OrderAnswer | OrderUnanswered> {
    const socket = this.openSocket();
    const connection = socket === undefined ? null : this.attachment(socket).connection;
    if (socket === undefined || connection?.phase !== "Open" || connection.protocolVersion < LINE_CHANNEL_PROTOCOL)
      return unanswered("the host has no connection now");
    const left = Date.parse(answerBy) - Date.now();
    if (left <= 0) return unanswered("the time for the order had passed before it could go out");
    const orderId = newId();
    const answer = Promise.withResolvers<OrderAnswer>();
    this.orders.set(orderId, answer.resolve);
    this.port(socket).send({ type: "Order", orderId, order });
    return within(left, "the host", answer.promise)
      .catch(() => unanswered("the host gave no answer in time"))
      .finally(() => this.orders.delete(orderId));
  }

  disconnect(reason: string): void {
    const socket = this.openSocket();
    if (socket !== undefined) control.close(this.port(socket), CloseCode.HeartbeatDeadline, reason);
  }

  private answersOrder(socket: WebSocket, message: string | ArrayBuffer): boolean {
    if (this.orders.size === 0 || typeof message !== "string") return false;
    if (this.attachment(socket).connection.phase !== "Open") return false;
    const answer = parseEnvelope(OrderAnswerSchema, message);
    if (!answer.ok) return false;
    this.orders.get(answer.value.orderId)?.(answer.value);
    return true;
  }

  send(message: StoredControlMessage, prepared?: PreparedMessage): Promise<OfferSent> {
    return this.deliver(message, prepared);
  }

  askSnapshot(order: Extract<BoxOrder, { type: "SnapshotRequest" }>, request: SnapshotRequest): Promise<OfferSent> {
    return this.deliver(order, undefined, request);
  }

  async askedSnapshots(): Promise<SnapshotRequest[]> {
    return this.ledger.load().asked;
  }

  private async deliver(
    message: StoredControlMessage,
    prepared?: PreparedMessage,
    request?: SnapshotRequest,
  ): Promise<OfferSent> {
    const host = this.host();
    if (host === null) throw new Error(`a ${message.type} reached a host object that was never registered`);
    if (host.revoked === 1) return "Offline";
    const needed = control.CONTROL_MESSAGE_VERSIONS[message.type];
    const answersReady = message.type === "TurnOffer" && message.joinedTurnIds !== undefined;
    const onlyOpen = !answersReady && (message.type === "TurnOffer" || needed > ChannelProtocol.Oldest);
    if (onlyOpen && this.openSocket() === undefined) return "Offline";
    if (this.openSocket() === undefined) {
      await control.send({ phase: "Closed" }, message, this.context(null, host, null), undefined, request);
      return this.revokedMark() ? "Offline" : "Sent";
    }
    const spoken = prepared ?? (await control.prepare(message, this.context(null, host, null)));
    const read = this.openSocket();
    const guest =
      read !== undefined &&
      this.attachment(read).connection.phase === "Open" &&
      (spoken?.type === "TurnOffer" || spoken?.type === "ClaudeSetupBoxOffer") &&
      spoken.harness === "Antigravity" &&
      (await supportsAntigravityGuest(this.env.DB, host.hostId));
    const open = this.openSocket();
    if (onlyOpen && open === undefined) return "Offline";
    if (open === undefined) {
      await control.send({ phase: "Closed" }, message, this.context(null, host, null), spoken, request);
      return this.revokedMark() ? "Offline" : "Sent";
    }
    const attachment = this.attachment(open);
    if ("protocolVersion" in attachment.connection && attachment.connection.protocolVersion < needed) return "Offline";
    if (
      guest &&
      open === read &&
      attachment.connection.phase === "Open" &&
      attachment.connection.protocolVersion >= ANTIGRAVITY_CHANNEL_PROTOCOL
    )
      attachment.connection = { ...attachment.connection, antigravity: true };
    const sent = control.send(attachment.connection, message, this.context(open, host, attachment), spoken, request);
    open.serializeAttachment(attachment);
    await sent;
    if (this.revokedMark()) return "Offline";
    if (message.type === "TurnOffer" && message.harness === "Antigravity") {
      const current = this.attachment(open).connection;
      if (current.phase !== "Open" || current.antigravity !== true || spoken?.type === "TurnWithdrawn")
        return "Incompatible";
    }
    return "Sent";
  }

  private revokedMark(): boolean {
    return this.host()?.revoked === 1;
  }

  private closeRevoked(socket: WebSocket): void {
    const host = this.host();
    if (host === null) throw new Error("a revoked host object lost its host row");
    if (socket.readyState === WebSocket.READY_STATE_OPEN)
      control.revoke(this.context(socket, host, null), "the tenant revoked this host");
  }

  async welcome(holds: BoxHold[], orders: BoxOrder[]): Promise<void> {
    const host = this.host();
    const welcoming = this.ctx
      .getWebSockets()
      .filter((socket) => this.attachment(socket).connection.phase === "Welcoming");
    const [socket] = welcoming;
    if (host === null || socket === undefined || welcoming.length > 1)
      throw new Error(`holds reached a host object with ${welcoming.length} connections waiting for Welcome, not one`);
    await control.welcome(holds, this.context(socket, host, this.attachment(socket)), orders);
  }

  private openSocket(): WebSocket | undefined {
    return this.ctx
      .getWebSockets()
      .find((socket) => !["Closed", "AwaitingHello"].includes(this.attachment(socket).connection.phase));
  }

  override async fetch(request: Request): Promise<Response> {
    const host = this.host();
    if (host === null) {
      return problem(404, {
        code: "NotFound",
        title: "Host not found",
        detail: `no host is enrolled under ${new URL(request.url).pathname}`,
        fix: "Enrol the host with tumpel-supervisor enrol",
      });
    }
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return problem(400, {
        code: "InvalidRequest",
        title: "Not a WebSocket",
        detail: "the host channel answers WebSocket upgrades only",
        fix: "Connect with tumpel-supervisor run",
      });
    }
    if (host.revoked === 1) return this.refuseUpgrade();
    const { tenantId, limit } = await this.frameLimit(host.hostId);
    if (this.revokedMark()) return this.refuseUpgrade();
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    const door = HostDoorSchema.safeParse(request.headers.get("x-tumpel-door")).data;
    const attachment: Attachment = {
      connection: { phase: "Closed" },
      boxCapacity: null,
      frames: frameRateAt(limit, null, Date.now()),
      forwarded: null,
      wakes: 0,
      heardAt: null,
      tenantId,
      ...(door !== undefined && { door }),
    };
    attachment.connection = control.challenge(this.port(server));
    server.serializeAttachment(attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  private async frameLimit(hostId: string): Promise<{ tenantId: string; limit: RateLimit }> {
    const read = await readHostLimits(this.env.DB, hostId);
    if (read === null) throw new Error(`host ${hostId} has a channel but no row in the hosts table; enrol it again`);
    return { tenantId: read.tenantId, limit: limitsInForce(read.stored).limits.hostFrames };
  }

  private async readFrameLimitAgain(socket: WebSocket, hostId: string): Promise<void> {
    const { limit } = await this.frameLimit(hostId);
    const attachment = this.attachment(socket);
    socket.serializeAttachment({ ...attachment, frames: frameRateAt(limit, attachment.frames, Date.now()) });
  }

  private async recordPass(socket: WebSocket, hostId: string, pass: SoftLimitPass, now: number): Promise<void> {
    const tenantId = await this.tenantOf(hostId);
    await tenantApi(this.env.TENANT, tenantId).call("recordSoftLimitPass", { tenantId, pass, now });
    const attachment = this.attachment(socket);
    if (!hasFrameRate(attachment.frames)) throw new Error(`host ${hostId} passed a frame limit its channel never read`);
    socket.serializeAttachment({ ...attachment, frames: signalled(attachment.frames) });
  }

  private refuseUpgrade(): Response {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    server.accept();
    this.closeRevoked(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (this.answersOrder(socket, message)) return Promise.resolve();
    return this.inOrder(
      () => this.handle(socket, message),
      () => this.closeRevoked(socket),
    );
  }

  override webSocketClose(socket: WebSocket): Promise<void> {
    return this.inOrder(
      () => this.closed(socket),
      () => undefined,
    );
  }

  override alarm(): Promise<void> {
    return this.inOrder(
      () => this.gone(),
      () => undefined,
    );
  }

  private inOrder(run: () => Promise<void>, revoked: () => void): Promise<void> {
    const ran = this.inbound.then(() => (this.revokedMark() ? revoked() : run()));
    this.inbound = ran.then(
      () => undefined,
      () => undefined,
    );
    return ran;
  }

  private async gone(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) !== null) return;
    const host = this.host();
    if (host === null) throw new Error("a host channel alarm fired on a host object that was never registered");
    const tenantId = await this.tenantOf(host.hostId);
    await tenantApi(this.env.TENANT, tenantId).call("hostGone", {
      tenantId,
      hostId: host.hostId,
      heardAt: new Date(await this.heardAt()).toISOString(),
    });
    for (const socket of this.ctx.getWebSockets()) {
      socket.serializeAttachment({ ...this.attachment(socket), forwarded: null, heardAt: null });
    }
  }

  private async heardAt(): Promise<number> {
    const stored = await this.ctx.storage.get<number>(HEARD_AT_KEY);
    if (stored === undefined)
      throw new Error("a host channel alarm fired before the channel heard a Hello or Heartbeat");
    return Math.max(stored, ...this.ctx.getWebSockets().map((socket) => this.attachment(socket).heardAt ?? 0));
  }

  private async arm(heardAt: number, alarm: number): Promise<void> {
    const stored = this.ctx.storage.put(HEARD_AT_KEY, heardAt);
    const armed = this.ctx.storage.setAlarm(alarm);
    await Promise.all([stored, armed]);
  }

  private async heard(socket: WebSocket, now: number): Promise<void> {
    socket.serializeAttachment({ ...this.attachment(socket), heardAt: now });
    const graceMs = presenceGraceMs(settingsOf(this.env));
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm < now + graceMs) await this.arm(now, now + 2 * graceMs);
  }

  private async closed(socket: WebSocket): Promise<void> {
    const { heardAt } = this.attachment(socket);
    if (heardAt !== null) await this.arm(heardAt, heardAt + presenceGraceMs(settingsOf(this.env)));
  }

  private async handle(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const host = this.host();
    if (host === null) throw new Error("a message reached a host object that was never registered");
    if (!hasFrameRate(this.attachment(socket).frames)) await this.readFrameLimitAgain(socket, host.hostId);
    const attachment = this.attachment(socket);
    const passes: SoftLimitPass[] = [];
    const context = this.context(socket, host, attachment, (pass) => passes.push(pass));
    if (typeof message !== "string") {
      control.close(context.port, CloseCode.ProtocolError, "channel messages are JSON text, not binary");
      return;
    }
    const now = Date.now();
    const { connection, event } = await control.receive(attachment.connection, message, context);
    attachment.connection = connection;
    if (event.kind === "Welcomed") attachment.boxCapacity = event.boxCapacity;
    socket.serializeAttachment(attachment);
    if (event.kind === "Welcomed") {
      for (const other of this.ctx.getWebSockets()) {
        if (other === socket) continue;
        other.serializeAttachment({ ...this.attachment(other), connection: { phase: "Closed" }, heardAt: null });
        other.close(CloseCode.Replaced, "a newer connection from this host replaced this one");
      }
    }
    for (const pass of passes) {
      await this.recordPass(socket, host.hostId, pass, now).catch((error: unknown) => {
        console.error(`host ${host.hostId} passed its soft frame limit, and the tenant did not record it`, error);
      });
    }
    if (event.kind === "FrameRefused") {
      console.error(`FrameRefused: host ${host.hostId} frame ${event.seq}: ${event.reason}`);
      this.recordRefused(operationalIndex(attachment.tenantId ?? this.tenantId), event.frameType, "Protocol", now);
      return;
    }
    if (event.kind === "FrameRateLimited") {
      this.recordRefused(operationalIndex(attachment.tenantId ?? this.tenantId), event.frameType, "RateLimited", now);
      writeRateRefused(this.env, await this.tenantOf(host.hostId), "HostFrames", "Host", now);
      return;
    }
    if (event.kind === "Message") return this.take(socket, host.hostId, event.frame, attachment, context);
    if (event.kind === "Heartbeat") return this.heartbeat(socket, host.hostId, event, now, attachment, context);
    if (event.kind !== "Welcomed") return;
    const welcomed = event.channelProtocol < control.HOLDS_CHANNEL_PROTOCOL ? control.welcome(null, context) : null;
    const [, wakeDiskAvailableMib] = await Promise.all([
      welcomed,
      this.hello(socket, host.hostId, event, now, context),
    ]);
    socket.serializeAttachment({ ...this.attachment(socket), wakeDiskAvailableMib });
  }

  private async take(
    socket: WebSocket,
    hostId: string,
    frame: Frame<HostMessage>,
    attachment: Attachment,
    context: control.ControlContext,
  ): Promise<void> {
    const started = Date.now();
    const { handled, outcome } = await this.forward(hostId, frame.message).then(
      (answer): { handled: Handled; outcome: FrameOutcome } =>
        "unprocessed" in answer
          ? { handled: { kind: "Unstored", detail: answer.unprocessed }, outcome: "Unstored" }
          : {
              handled: { kind: "Stored", reply: answer.reply },
              outcome: answer.reply?.type === "Refused" ? "Refused" : "Stored",
            },
      (failure: unknown): { handled: Handled; outcome: FrameOutcome } => {
        const error = failure instanceof DrizzleQueryError ? (failure.cause ?? failure) : failure;
        const unstored = resendable(error, frame.message.type);
        const outcome: FrameOutcome = durableObjectReset(error) ? "Reset" : unstored ? "Unstored" : "Refused";
        return {
          handled: unstored
            ? { kind: "Unstored", detail: errorOf(error).message }
            : { kind: "Stored", reply: refusal(frame.message.type, error) },
          outcome,
        };
      },
    );
    const finished = Date.now();
    const index = operationalIndex(attachment.tenantId ?? this.tenantId);
    writeOperationalMetric(this.env, {
      index,
      metric: "controlplane.frame.duration",
      at: finished,
      value: Math.max(0, finished - started),
      dimensions: { frameType: frame.message.type, outcome },
    });
    if (handled.kind === "Unstored") {
      const reason = `the control plane failed to store frame ${frame.seq} (${frame.message.type}): ${handled.detail}`;
      console.error(`FrameUnstored: host ${hostId}: ${reason}`);
      control.close(context.port, CloseCode.StoreFailed, reason);
      return;
    }
    await this.answer(index, hostId, frame, handled.reply, finished, attachment, context);
    const current = this.attachment(socket);
    if (current.connection.phase !== "Open") return;
    const connection = control.acknowledge(current.connection, frame.seq, context);
    socket.serializeAttachment({ ...current, connection });
  }

  private async heartbeat(
    socket: WebSocket,
    hostId: string,
    beat: Heartbeat,
    now: number,
    attachment: Attachment,
    context: control.ControlContext,
  ): Promise<void> {
    if (attachment.connection.phase !== "Open") return;
    await this.heard(socket, now);
    const held = this.attachment(socket);
    if (hasFrameRate(held.frames) && now - held.frames.readAt >= LIMITS_MAX_AGE_MS) {
      socket.serializeAttachment({ ...held, frames: { ...held.frames, readAt: now } });
      await this.readFrameLimitAgain(socket, hostId).catch((error: unknown) => {
        console.error(`host ${hostId} keeps its frame limit for a minute, because reading it failed`, error);
      });
    }
    const tenantId = await this.tenantOf(hostId);
    const { stored, memory } = splitTurnMemory(beat.telemetry);
    const recorded = this.recording.then(() => this.telemetry(tenantId, hostId, stored));
    this.recording = recorded.catch(() => undefined);
    this.ctx.waitUntil(recorded);
    if (memory.length > 0)
      this.ctx.waitUntil(tenantApi(this.env.TENANT, tenantId).call("recordTurnMemory", { hostId, turns: memory }));
    const ledger = control.unackedLedger(attachment.connection, context);
    const heldTurnIds = [...beat.heldTurnIds, ...unackedOffers(ledger).map(({ turnId }) => turnId)];
    const heldSessionIds = [...beat.heldSessionIds, ...goingOffers(ledger).map(({ sessionId }) => sessionId)];
    const boxCapacity = boxCapacityOf(attachment);
    const digest = await sha256Hex(
      JSON.stringify(tenantRelevant(beat, heldTurnIds, heldSessionIds, boxCapacity, ledger.sent)),
    );
    const before = this.attachment(socket);
    const diskRose = reachedWakeDisk(before.wakeDiskAvailableMib, beat.diskFree);
    const forward = nextForward(before.forwarded, digest, beat.diskFree, diskRose);
    if (forward !== null) {
      const { wakeDiskAvailableMib } = await tenantApi(this.env.TENANT, tenantId).call("hostHeartbeat", {
        tenantId,
        hostId,
        boxCapacity,
        usage: beat.usage,
        diskFree: beat.diskFree,
        reportedHealth: beat.reportedHealth,
        reportedHealthDetail: beat.reportedHealthDetail,
        now,
        channelProtocol: attachment.connection.protocolVersion,
        heldSessionIds,
        heldClaudeSetupIds: beat.heldClaudeSetupIds,
        heldTurnIds,
      });
      const current = this.attachment(socket);
      const forwarded = current.wakes === before.wakes ? forward : null;
      socket.serializeAttachment({ ...current, forwarded, wakeDiskAvailableMib });
    }
    if (socket.readyState === WebSocket.READY_STATE_OPEN) control.beat(context);
  }

  private async answer(
    index: string,
    hostId: string,
    frame: Frame<HostMessage>,
    reply: HostReply | null,
    at: number,
    attachment: Attachment,
    context: control.ControlContext,
  ): Promise<void> {
    if (reply === null) return;
    if (reply.type === "TurnHandoff")
      throw new Error(`the tenant answered host ${hostId} with a TurnHandoff, which it sends itself`);
    if (reply.type === "Refused") {
      console.error(`FrameRefused: host ${hostId} frame ${frame.seq} (${frame.message.type}): ${reply.reason}`);
      this.recordRefused(index, frame.message.type, "Tenant", at);
      return control.refuseFrame(context.port, frame.seq, reply.reason);
    }
    return control.send(attachment.connection, reply, context);
  }

  private recordRefused(
    index: string,
    frameType: control.RefusedFrameType,
    reason: FrameRefusalReason,
    at: number,
  ): void {
    writeOperationalMetric(this.env, {
      index,
      metric: "controlplane.frame.refused",
      at,
      value: 1,
      dimensions: { frameType, reason },
    });
  }

  private async hello(
    socket: WebSocket,
    hostId: string,
    welcomed: control.Welcomed,
    now: number,
    context: control.ControlContext,
  ): Promise<number | undefined> {
    await this.heard(socket, now);
    const db = centralDb(this.env.DB);
    const {
      channelProtocolOldest,
      protocolVersion: channelProtocolVersion,
      guestProtocol,
      supervisorVersion,
    } = welcomed;
    await db.batch([
      db
        .update(hosts)
        .set({ supervisorVersion, updatedAt: sql`max(${now}, ${hosts.updatedAt} + 1)` })
        .where(and(eq(hosts.hostId, hostId), ne(hosts.supervisorVersion, supervisorVersion))),
      channelProtocolOldest === undefined
        ? db.delete(hostChannelProtocols).where(eq(hostChannelProtocols.hostId, hostId))
        : db
            .insert(hostChannelProtocols)
            .values({ hostId, channelProtocolOldest, channelProtocolVersion })
            .onConflictDoUpdate({
              target: hostChannelProtocols.hostId,
              set: { channelProtocolOldest, channelProtocolVersion },
              setWhere: or(
                ne(hostChannelProtocols.channelProtocolOldest, channelProtocolOldest),
                ne(hostChannelProtocols.channelProtocolVersion, channelProtocolVersion),
              ),
            }),
      guestProtocol === undefined
        ? db.delete(hostGuestProtocols).where(eq(hostGuestProtocols.hostId, hostId))
        : db
            .insert(hostGuestProtocols)
            .values({ hostId, ...guestProtocol })
            .onConflictDoUpdate({
              target: hostGuestProtocols.hostId,
              set: guestProtocol,
              setWhere: or(
                ne(hostGuestProtocols.guestProtocolOldest, guestProtocol.guestProtocolOldest),
                ne(hostGuestProtocols.guestProtocolVersion, guestProtocol.guestProtocolVersion),
              ),
            }),
    ]);
    const tenantId = await this.tenantOf(hostId);
    await this.tellDoor(tenantId, hostId, this.attachment(socket).door);
    const going = goingOffers(control.unackedLedger(this.attachment(socket).connection, context));
    const { wakeDiskAvailableMib } = await tenantApi(this.env.TENANT, tenantId).call("hostHello", {
      tenantId,
      hostId,
      boxCapacity: welcomed.boxCapacity,
      usage: welcomed.usage,
      diskFree: welcomed.diskFree,
      now,
      channelProtocol: welcomed.channelProtocol,
      heldTurnIds: [...welcomed.heldTurnIds, ...going.map(({ turnId }) => turnId)],
    });
    return wakeDiskAvailableMib;
  }

  private async tellDoor(tenantId: string, hostId: string, door: HostDoor | undefined): Promise<void> {
    if (door === undefined && (await this.ctx.storage.get<boolean>(DOOR_KEY)) === undefined) return;
    if (door !== undefined) await this.ctx.storage.put(DOOR_KEY, true);
    await this.env.TENANT.getByName(tenantId).hostDoor(hostId, door);
    if (door === undefined) await this.ctx.storage.delete(DOOR_KEY);
  }

  private async tenantOf(hostId: string): Promise<string> {
    if (this.tenantId !== undefined) return this.tenantId;
    const row = await centralDb(this.env.DB)
      .select({ tenantId: hosts.tenantId })
      .from(hosts)
      .where(eq(hosts.hostId, hostId))
      .get();
    if (row === undefined)
      throw new Error(`host ${hostId} has a channel but no row in the hosts table; enrol it again`);
    this.tenantId = row.tenantId;
    return row.tenantId;
  }

  private async forward(hostId: string, message: HostMessage): Promise<TenantResult<"hostMessage">> {
    const tenantId = await this.tenantOf(hostId);
    const tenant = tenantApi(this.env.TENANT, tenantId);
    if (isSupervisorUpdate(message)) {
      if (message.type === "SupervisorUpdateStep" && message.phase === "WaitingForIdle") return { reply: null };
      await tenant.call("supervisorUpdate", { hostId, message });
      return { reply: null };
    }
    if (message.type === "TurnReady") {
      await this.env.TENANT.getByName(tenantId).turnReady(hostId, message);
      return { reply: null };
    }
    return tenant.call("hostMessage", { tenantId, hostId, message });
  }

  private async telemetry(
    tenantId: string,
    hostId: string,
    { instruments, samples, turns }: MetricBatch,
  ): Promise<void> {
    if (instruments.length === 0 && samples.length === 0 && turns.length === 0) return;
    const signed = <Point extends { dimensions: Record<string, string> }>(point: Point): Point => ({
      ...point,
      dimensions: { ...point.dimensions, hostId },
    });
    const batch = {
      instruments,
      samples: samples.map(signed),
      turns: stampTurnPoints(turns, hostId, await this.handedVariables(tenantId, hostId, turns)),
    };
    const reserved = builtInRefusal(batch);
    if (reserved !== null) {
      console.error(`TelemetryRejected: host ${hostId} sent a telemetry batch the control plane refused: ${reserved}`);
      return;
    }
    const known = await this.knownKinds(metricsOf(batch));
    if (metricsOf(batch).every((metric) => known.has(metric)) && pointCount(batch) <= METRICS_LIMITS.pointsPerRecord) {
      const refusal = kindRefusal(batch, (metric) => known.get(metric));
      if (refusal !== null) {
        console.error(`TelemetryRejected: host ${hostId} sent a telemetry batch the control plane refused: ${refusal}`);
        return;
      }
      const sink = metricSink(this.env);
      for (const point of metricPointsOf(tenantId, batch)) sink.write(point);
      return;
    }
    const metrics = this.env.TENANT_METRICS.getByName(tenantId);
    for (const part of metricBatches(batch, METRICS_LIMITS)) {
      const recorded: unknown = await metrics.record(part).catch((error: unknown) => {
        console.error(
          `TelemetryRejected: host ${hostId} sent a telemetry batch the metrics store refused: ${error instanceof Error ? error.message : String(error)}`,
        );
        return [];
      });
      const kinds = recorded === STORE_ON_PREVIOUS_CODE ? [] : RecordedKindsSchema.parse(recorded);
      for (const fresh of chunksOf(kinds.filter(({ metric }) => !known.has(metric)))) {
        await this.ctx.storage.put(
          Object.fromEntries(fresh.map(({ metric, kind }) => [METRIC_KIND_PREFIX + metric, kind])),
        );
      }
    }
  }

  private async handedVariables(
    tenantId: string,
    hostId: string,
    turns: MetricBatch["turns"],
  ): Promise<Map<string, string[]>> {
    const turnIds = costTurnIds(turns);
    if (turnIds.length === 0) return new Map();
    const { handed } = await tenantApi(this.env.TENANT, tenantId).call("listHandedVariables", { hostId, turnIds });
    return new Map(handed.map(({ turnId, variableNames }) => [turnId, variableNames]));
  }

  private async knownKinds(metrics: string[]): Promise<Map<string, string>> {
    const known = new Map<string, string>();
    for (const chunk of chunksOf(metrics)) {
      const stored = await this.ctx.storage.get<string>(chunk.map((metric) => METRIC_KIND_PREFIX + metric));
      for (const [key, kind] of stored) known.set(key.slice(METRIC_KIND_PREFIX.length), kind);
    }
    return known;
  }

  private host(): HostRow | null {
    return this.db.select().from(hostSchema.host).get() ?? null;
  }

  private attachment(socket: WebSocket): Attachment {
    const attachment: unknown = socket.deserializeAttachment();
    if (!isAttachment(attachment)) throw new Error("a host channel socket carries no connection state");
    const { connection } = attachment;
    return {
      forwarded: null,
      wakes: 0,
      heardAt: null,
      ...attachment,
      connection:
        connection.phase === "Open"
          ? { ...connection, acked: connection.acked ?? 0, replayedThrough: connection.replayedThrough ?? 0 }
          : connection,
    };
  }

  private port(socket: WebSocket | null): control.ControlContext["port"] {
    if (socket === null) {
      return {
        send: (envelope: ControlEnvelope) => {
          throw new Error(`a ${envelope.type} was sent to a host with no open connection`);
        },
        close: () => undefined,
      };
    }
    return {
      send: (envelope: ControlEnvelope) => {
        const data = JSON.stringify(envelope);
        if (this.revokedMark()) return this.closeRevoked(socket);
        try {
          socket.send(data);
        } catch {
          return;
        }
      },
      close: (code: number, reason: string) => socket.close(code, reason.slice(0, CLOSE_REASON_LIMIT)),
    };
  }

  private context(
    socket: WebSocket | null,
    host: HostRow,
    attachment: Attachment | null,
    softLimitPassed: (pass: SoftLimitPass) => unknown = () => undefined,
  ): control.ControlContext {
    return {
      port: this.port(socket),
      host: { hostId: host.hostId, publicKey: host.publicKey, revoked: host.revoked === 1 },
      ledger: this.ledger,
      connection: {
        load: () => (socket === null ? { phase: "Closed" } : this.attachment(socket).connection),
        save: (connection) => {
          if (socket === null) throw new Error("a connection was saved for a host with no socket");
          socket.serializeAttachment({ ...this.attachment(socket), connection });
        },
      },
      prepareOffer: async (offer) => {
        const tenantId = await this.tenantOf(host.hostId);
        const { prepared } = await tenantApi(this.env.TENANT, tenantId).call("prepareOffer", {
          tenantId,
          turnId: offer.turnId,
          boxId: offer.boxId,
          hostId: host.hostId,
          now: Date.now(),
        });
        return prepared;
      },
      prepareClaudeSetup: async (stored) => {
        const tenantId = await this.tenantOf(host.hostId);
        const { prepared } = await tenantApi(this.env.TENANT, tenantId).call("prepareClaudeSetup", {
          tenantId,
          stored,
          hostId: host.hostId,
          now: Date.now(),
        });
        return prepared;
      },
      messageVersions: control.CONTROL_MESSAGE_VERSIONS,
      admitFrame: (type) => {
        if (attachment === null || !hasFrameRate(attachment.frames))
          throw new Error("a frame reached a host channel with no connection, or before its limit was read");
        const { hard } = attachment.frames.limit;
        const { frames, pass, retryAt } = admitFrame(attachment.frames, host.hostId, type, Date.now());
        attachment.frames = frames;
        if (pass !== null) softLimitPassed(pass);
        if (retryAt === null) return null;
        const retryAfter = new Date(retryAt);
        return {
          reason: `${passedHard({ kind: "Host", hostId: host.hostId }, "HostFrames", hard)}, so the control plane recorded nothing of this frame; send no frames until ${retryAfter.toISOString()}`,
          framesPerMinute: hard.perMinute,
          retryAfter,
        };
      },
      now: () => new Date(),
    };
  }
}
