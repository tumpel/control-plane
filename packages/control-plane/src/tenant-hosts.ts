import { AsyncLocalStorage } from "node:async_hooks";
import { OrderUnansweredSchema } from "@tumpel/internal";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { spokenAt } from "./channel/control.ts";
import {
  type HostMessage,
  type HostOrder,
  type OrderAnswer,
  OrderAnswerSchema,
  type PreparedClaudeSetup,
  type PreparedMessage,
  SIGNED_CHANNEL_PROTOCOL,
  type SpokenMessage,
  type StoredClaudeSetupCode,
  type StoredClaudeSetupOffer,
  type StoredControlMessage,
  type TurnReady,
  type TurnSteer,
} from "./channel/protocol.ts";
import { hostReports } from "./db/tenant-schema.ts";
import type { OfferSent } from "./hosts";
import { isSupervisorUpdate } from "./supervisor-updates";
import { type TenantResult, type TenantStub, tenantApi } from "./tenant-api.ts";
import type { HostLine } from "./tenant-line.ts";
import type { HostOrders, OrderUnanswered } from "./work.ts";

const HEARD_WITHIN_MS = 30_000;
const SPOKEN = {
  phase: "Open",
  protocolVersion: SIGNED_CHANNEL_PROTOCOL,
  cursor: 0,
  acked: 0,
  replayedThrough: 0,
  antigravity: true,
  unnamedModel: true,
} as const;
const AnswerSchema = z.union([OrderAnswerSchema, OrderUnansweredSchema]);

type HostRequest = { hostId: string; signedAt: number; next: SpokenMessage[]; open: boolean };
type OpenOrder = Exclude<HostOrder, { type: "TurnStart" | "TurnSteer" | "TurnStop" | "LineRead" }>;

const requests = new AsyncLocalStorage<HostRequest>();

export const requestSignedAt = (): number | undefined => requests.getStore()?.signedAt;

export const serveHost = async <Answer>(
  hostId: string,
  signedAt: string,
  serve: () => Promise<Answer>,
): Promise<{ answer: Answer; next: SpokenMessage[] }> => {
  const request: HostRequest = { hostId, signedAt: Date.parse(signedAt), next: [], open: true };
  try {
    return { answer: await requests.run(request, serve), next: request.next };
  } finally {
    request.open = false;
  }
};

export const online = () =>
  sql<number>`iif(${hostReports.channelProtocol} < ${SIGNED_CHANNEL_PROTOCOL}, ${hostReports.present}, ${hostReports.heardAt} > ${Date.now() - HEARD_WITHIN_MS})`;

export const openOrdersOf = (orders: SpokenMessage[]): OpenOrder[] => {
  const byId = new Map<string, OpenOrder>();
  for (const order of orders as OpenOrder[]) {
    const { snapshotId, claudeSetupId, boxId }: Partial<Record<string, unknown>> = order;
    byId.set(`${order.type} ${snapshotId ?? claudeSetupId ?? boxId}`, order);
  }
  return [...byId.values()];
};

export const storeHostMessage = async (
  tenants: { getByName(name: string): TenantStub & { turnReady(hostId: string, ready: TurnReady): Promise<void> } },
  tenantId: string,
  hostId: string,
  message: HostMessage,
): Promise<TenantResult<"hostMessage">> => {
  const tenant = tenantApi(tenants, tenantId);
  if (isSupervisorUpdate(message)) {
    if (message.type === "SupervisorUpdateStep" && message.phase === "WaitingForIdle") return { reply: null };
    await tenant.call("supervisorUpdate", { hostId, message });
    return { reply: null };
  }
  if (message.type === "TurnReady") {
    await tenants.getByName(tenantId).turnReady(hostId, message);
    return { reply: null };
  }
  return tenant.call("hostMessage", { tenantId, hostId, message });
};

export interface HostLink extends HostOrders {
  raiseWake(): Promise<boolean>;
  steer(steers: TurnSteer[]): Promise<void>;
  send(message: StoredControlMessage, prepared?: PreparedMessage): Promise<OfferSent>;
}

export interface SignedHostTenant {
  line: HostLine;
  orders: { order(hostId: string, order: HostOrder, answerBy: string): Promise<unknown> };
  online(): boolean;
  offered(turnId: string): void;
  prepareClaudeSetup(stored: StoredClaudeSetupOffer | StoredClaudeSetupCode): Promise<PreparedClaudeSetup>;
  waitUntil(given: Promise<unknown>): void;
}

export class SignedHost implements HostLink {
  private readonly hostId: string;
  private readonly tenant: SignedHostTenant;

  constructor(hostId: string, tenant: SignedHostTenant) {
    this.hostId = hostId;
    this.tenant = tenant;
  }

  async order(hostId: string, order: HostOrder, answerBy: string): Promise<OrderAnswer | OrderUnanswered> {
    return AnswerSchema.parse(await this.tenant.orders.order(hostId, order, answerBy));
  }

  async raiseWake(): Promise<boolean> {
    return this.tenant.online();
  }

  async steer(steers: TurnSteer[]): Promise<void> {
    const oldestFirst = async (): Promise<void> => {
      for (const steer of steers) await this.tenant.line.order(this.hostId, steer, Date.now());
    };
    this.tenant.waitUntil(oldestFirst());
  }

  async send(message: StoredControlMessage, prepared?: PreparedMessage): Promise<OfferSent> {
    if (message.type === "TurnCancel") {
      this.give({ type: "TurnStop", turnIds: [message.turnId] });
      return "Sent";
    }
    if (message.type === "TurnOffer" && message.joinedTurnIds === undefined) return this.start(message);
    const setup = message.type === "ClaudeSetupBoxOffer" || message.type === "ClaudeSetupBoxCode";
    const ready = setup ? (await this.tenant.prepareClaudeSetup(message)).message : prepared;
    const spoken = spokenAt(ready ?? (message as PreparedMessage), SPOKEN);
    const request = requests.getStore();
    if (request?.open === true && request.hostId === this.hostId) request.next.push(spoken);
    else this.give(spoken as OpenOrder);
    return "Sent";
  }

  private async start(offer: Extract<StoredControlMessage, { type: "TurnOffer" }>): Promise<OfferSent> {
    const { turnId, sessionId, prompt, boxMemoryMib, boxDiskMib } = offer;
    if (boxMemoryMib === undefined || boxDiskMib === undefined) throw new Error(`turn ${turnId} has no box size`);
    const order = { type: "TurnStart" as const, turnId, sessionId, prompt, boxMemoryMib, boxDiskMib };
    const given = await this.tenant.line.give(turnId, this.hostId, order, Date.now(), () =>
      this.tenant.offered(turnId),
    );
    return given.kind === "Taken" ? "Sent" : "Offline";
  }

  private give(order: HostOrder): void {
    this.tenant.waitUntil(this.tenant.line.order(this.hostId, order, Date.now()));
  }
}
