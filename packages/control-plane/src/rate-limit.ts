import type { AdmissionRefusedSchema, AdmitBudgetsSchema, AdmitSenderSchema } from "@tumpel/schemas";
import type { z } from "zod";
import {
  addressOf,
  BUDGET_FIX,
  BUDGET_SECONDS,
  type Budget,
  type BudgetClient,
  hasRoom,
  passedBudget,
  type Refused,
} from "./budgets.ts";
import { idOf, passedHard, type SignedInClient } from "./client-rate.ts";
import { BodyRefused } from "./http.ts";
import type { SignedInCaller } from "./identity.ts";
import type { RateLimitKind } from "./limits.ts";
import { type TenantNamespace, tenantApi } from "./tenant-api.ts";

export type AdmissionRefused = z.infer<typeof AdmissionRefusedSchema>;
type AdmitSender = z.infer<typeof AdmitSenderSchema>;
type AdmitBudgets = z.infer<typeof AdmitBudgetsSchema>;

export type BudgetEnv = Record<
  | "SIGN_IN_BUDGET"
  | "DEVICE_BUDGET"
  | "SESSION_BUDGET"
  | "MCP_BUDGET"
  | "WEBHOOK_BUDGET"
  | "ADDRESS_BUDGET"
  | "TENANT_LIMIT",
  Budget
>;
type AdmittingEnv = BudgetEnv & { TENANT: TenantNamespace };

export class RateLimited extends Error {
  readonly retryAfterSeconds: number;
  readonly fix: string;

  constructor(message: string, retryAfterSeconds: number, fix: string) {
    super(message);
    this.retryAfterSeconds = retryAfterSeconds;
    this.fix = fix;
  }
}

type Sender = { tenantId?: string; client?: SignedInClient; turnId?: string };

type Tracked = {
  call: string;
  refusedBody: Response | null;
  sender: Sender;
  guard: { counted: boolean; refused: Refused | null };
};

const UNROUTED = "Unrouted";

const requests = new WeakMap<object, Tracked>();

export const tracked = <E extends object>(env: E): E => {
  const own = { ...env };
  requests.set(own, { call: UNROUTED, refusedBody: null, sender: {}, guard: { counted: false, refused: null } });
  return own;
};

const trackedOf = (env: object): Tracked => {
  const request = requests.get(env);
  if (request === undefined) throw new Error("this request did not come through tracked, so nothing counts it");
  return request;
};

export const nestedCall = <E extends object>(env: E): E => {
  const nested = { ...env };
  requests.set(nested, { ...trackedOf(env), call: UNROUTED });
  return nested;
};

const templateOf = ({ 0: path, indices }: RegExpExecArray): string => {
  if (indices?.groups === undefined) throw new Error(`the route of ${path} names no id, or lacks the d flag`);
  return Object.entries(indices.groups)
    .filter(([, at]) => at !== undefined)
    .reverse()
    .reduce((template, [name, [start, end]]) => `${template.slice(0, start)}{${name}}${template.slice(end)}`, path);
};

export const nameCall = (env: object, request: Request, matched: RegExpExecArray | null = null): void => {
  const path = matched === null ? new URL(request.url).pathname : templateOf(matched);
  const held = trackedOf(env);
  held.call = `${request.method} ${path}`;
  if (held.refusedBody !== null) throw new BodyRefused(held.refusedBody);
};

export const refuseBody = (env: object, refused: Response): void => {
  trackedOf(env).refusedBody = refused;
};

export const nameSender = (env: object, sender: Sender): void => {
  trackedOf(env).sender = sender;
};

export const senderOf = (env: object): Sender & { call: string; refused: Refused | null } => {
  const { call, sender, guard } = trackedOf(env);
  return { call, refused: guard.refused, ...sender };
};

const guardClient = async (
  env: object,
  budget: Budget,
  client: BudgetClient,
  tenantLimit: Budget | null = null,
): Promise<void> => {
  const { guard } = trackedOf(env);
  if (guard.counted) return;
  guard.counted = true;
  if (!(await hasRoom(budget, client))) guard.refused = client;
  else if (tenantLimit !== null && !(await tenantLimit.limit({ key: String(client.tenantId) })).success)
    guard.refused = { ...client, endpoint: "Tenant" };
  if (guard.refused !== null) throw new RateLimited(passedBudget(guard.refused), BUDGET_SECONDS, BUDGET_FIX);
};

export const guardAddress = (env: BudgetEnv, request: Request): Promise<void> =>
  guardClient(env, env.ADDRESS_BUDGET, addressOf(request));

export const guardWebhook = (env: BudgetEnv, tenantId: string | undefined, source: string): Promise<void> =>
  guardClient(env, env.WEBHOOK_BUDGET, { endpoint: "Webhooks", tenantId, clientKind: "Webhook", clientId: source });

const API_BUDGETS = {
  SignIn: "SIGN_IN_BUDGET",
  Device: "DEVICE_BUDGET",
  Session: "SESSION_BUDGET",
  Turn: "SESSION_BUDGET",
} as const;

export const guardCaller = (
  env: BudgetEnv,
  tenantId: string,
  clientKind: keyof typeof API_BUDGETS,
  clientId: string,
): Promise<void> => {
  const client = { tenantId, clientKind, clientId };
  return trackedOf(env).call === "POST /mcp"
    ? guardClient(env, env.MCP_BUDGET, { endpoint: "McpServer", ...client }, env.TENANT_LIMIT)
    : guardClient(env, env[API_BUDGETS[clientKind]], { endpoint: "ControlPlaneApi", ...client }, env.TENANT_LIMIT);
};

export const nameOpenCall = (
  env: BudgetEnv,
  request: Request,
  matched: RegExpExecArray | null = null,
): Promise<void> => {
  nameCall(env, request, matched);
  return guardAddress(env, request);
};

export const nameCaller = (env: BudgetEnv, { tenantId, client, origin }: SignedInCaller): Promise<void> => {
  nameSender(env, { tenantId, client, ...(origin.kind === "Turn" ? { turnId: origin.turnId } : {}) });
  return guardCaller(env, tenantId, client.kind, idOf(client));
};

export const secondsUntil = (at: string): number => Math.max(1, Math.ceil((Date.parse(at) - Date.now()) / 1000));

export const rateRefused = ({ client, limit, hard, retryAt }: AdmissionRefused): RateLimited => {
  const seconds = secondsUntil(retryAt);
  return new RateLimited(
    `${passedHard(client, limit, hard)}. Nothing of this request was written. Send it again after ${seconds} ${seconds === 1 ? "second" : "seconds"}`,
    seconds,
    "Send the same request again after that time. An Owner reads and raises the limits with /v1/limits",
  );
};

const RECOVERY_CALL = "POST /ops/recovery";

const READING_CALLS: ReadonlySet<string> = new Set([
  "POST /v1/turns/{turnId}/connectors/{connectorId}/token",
  "POST /v1/turns/{turnId}/github-tokens/{owner}",
  "POST /v1/triggers/test",
  "POST /v1/tenant-config/plan",
  "POST /v1/prebuilds/preview",
]);

const UNBUDGETED_CALLS: ReadonlySet<string> = new Set([
  "GET /v1/metrics",
  "GET /v1/limits",
  "PUT /v1/limits",
  "GET /v1/deployment-limits",
  "PATCH /v1/deployment-limits",
]);

const budgetsOf = (call: string): AdmitBudgets => {
  if (UNBUDGETED_CALLS.has(call)) return "None";
  return call.startsWith("GET ") ? "Reading" : "All";
};

const admit = async (
  env: AdmittingEnv,
  tenantId: string,
  sender: AdmitSender,
  request: { call: string; kind: RateLimitKind; budgets: AdmitBudgets },
): Promise<void> => {
  const answer = await tenantApi(env.TENANT, tenantId).call("admit", {
    tenantId,
    sender,
    ...request,
    now: Date.now(),
  });
  if (answer.kind === "Refused") throw rateRefused(answer);
};

const admitCall = (env: AdmittingEnv, tenantId: string, sender: AdmitSender): Promise<void> => {
  const { call } = trackedOf(env);
  const reads = call.startsWith("GET ") || READING_CALLS.has(call);
  return admit(env, tenantId, sender, { call, kind: reads ? "Reads" : "Writes", budgets: budgetsOf(call) });
};

export const admitCaller = async (env: AdmittingEnv, { tenantId, client, origin }: SignedInCaller): Promise<void> => {
  if (trackedOf(env).call === RECOVERY_CALL) return;
  if (client.kind !== "Session") return admitCall(env, tenantId, client);
  if (origin.kind !== "Turn") throw new Error(`session ${client.sessionId} sent a request that names no turn`);
  return admitCall(env, tenantId, { kind: "Turn", turnId: origin.turnId });
};

export const admitTurn = async (env: AdmittingEnv, tenantId: string, turnId: string): Promise<void> => {
  nameSender(env, { tenantId, turnId });
  await guardCaller(env, tenantId, "Turn", turnId);
  await admitCall(env, tenantId, { kind: "Turn", turnId });
};

export const admitDelivery = (env: AdmittingEnv, tenantId: string, source: string, event: string): Promise<void> =>
  admit(env, tenantId, { kind: "Webhook", source }, { call: event, kind: "WebhookDeliveries", budgets: "All" });
