import { AsyncLocalStorage } from "node:async_hooks";
import { OrderUnansweredSchema } from "@tumpel/internal";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { hostReports } from "./db/tenant-schema.ts";
import {
  type ControlMessage,
  type HostMessage,
  type HostOrder,
  type OrderAnswer,
  OrderAnswerSchema,
  type PreparedClaudeSetup,
  type SentMessage,
  type StoredClaudeSetupCode,
  type StoredClaudeSetupOffer,
  type StoredOffer,
  type TurnReady,
  type TurnSteer,
} from "./host-protocol.ts";
import { isSupervisorUpdate } from "./supervisor-updates";
import { type TenantResult, type TenantStub, tenantApi } from "./tenant-api.ts";
import type { HostLine } from "./tenant-line.ts";
import type { HostOrders, OrderUnanswered } from "./work.ts";

const HEARD_WITHIN_MS = 30_000;
const AnswerSchema = z.union([OrderAnswerSchema, OrderUnansweredSchema]);

type HostRequest = { hostId: string; signedAt: number; next: ControlMessage[]; open: boolean };
type OpenOrder = Exclude<HostOrder, { type: "TurnStart" | "TurnSteer" | "TurnStop" | "LineRead" }>;

const requests = new AsyncLocalStorage<HostRequest>();

export const requestSignedAt = (): number | undefined => requests.getStore()?.signedAt;

export const requestHost = (): string | undefined => requests.getStore()?.hostId;

export const serveHost = async <Answer>(
  hostId: string,
  signedAt: string,
  serve: () => Promise<Answer>,
): Promise<{ answer: Answer; next: ControlMessage[] }> => {
  const request: HostRequest = { hostId, signedAt: Date.parse(signedAt), next: [], open: true };
  try {
    return { answer: await requests.run(request, serve), next: request.next };
  } finally {
    request.open = false;
  }
};

export const online = () => sql<number>`${hostReports.heardAt} > ${Date.now() - HEARD_WITHIN_MS}`;

export const openOrdersOf = (orders: ControlMessage[]): OpenOrder[] => {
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
  steer(steers: TurnSteer[]): Promise<void>;
  start(offer: StoredOffer): Promise<boolean>;
  send(message: SentMessage): Promise<void>;
}

export interface SignedHostTenant {
  line: HostLine;
  orders: { order(hostId: string, order: HostOrder, answerBy: string): Promise<unknown> };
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

  async steer(steers: TurnSteer[]): Promise<void> {
    const oldestFirst = async (): Promise<void> => {
      for (const steer of steers) await this.tenant.line.order(this.hostId, steer, Date.now());
    };
    this.tenant.waitUntil(oldestFirst());
  }

  async send(message: SentMessage): Promise<void> {
    if (message.type === "TurnCancel") return this.give({ type: "TurnStop", turnIds: [message.turnId] });
    const setup = message.type === "ClaudeSetupBoxOffer" || message.type === "ClaudeSetupBoxCode";
    const ready = setup ? (await this.tenant.prepareClaudeSetup(message)).message : message;
    const request = requests.getStore();
    if (request?.open === true && request.hostId === this.hostId) request.next.push(ready);
    else this.give(ready as OpenOrder);
  }

  async start({ turnId, sessionId, prompt, boxMemoryMib, boxDiskMib }: StoredOffer): Promise<boolean> {
    if (boxMemoryMib === undefined || boxDiskMib === undefined) throw new Error(`turn ${turnId} has no box size`);
    const order = { type: "TurnStart" as const, turnId, sessionId, prompt, boxMemoryMib, boxDiskMib };
    const given = await this.tenant.line.give(turnId, this.hostId, order, Date.now(), () =>
      this.tenant.offered(turnId),
    );
    return given.kind === "Taken";
  }

  private give(order: HostOrder): void {
    this.tenant.waitUntil(this.tenant.line.order(this.hostId, order, Date.now()));
  }
}
