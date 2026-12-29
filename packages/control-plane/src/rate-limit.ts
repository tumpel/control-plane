import {
  addressOf,
  BUDGET_FIX,
  BUDGET_SECONDS,
  type Budget,
  type BudgetClient,
  hasRoom,
  passedBudget,
  webhookOf,
} from "./budgets.ts";
import { idOf, type SignedInClient } from "./client-rate.ts";
import { BodyRefused } from "./http.ts";
import type { SignedInCaller } from "./identity.ts";

export type BudgetEnv = Record<
  | "EDGE_GUARD"
  | "SIGN_IN_BUDGET"
  | "DEVICE_BUDGET"
  | "SESSION_BUDGET"
  | "MCP_BUDGET"
  | "WEBHOOK_BUDGET"
  | "ADDRESS_BUDGET"
  | "TENANT_LIMIT",
  Budget
>;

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
  guard: { counted: boolean; refused: BudgetClient | null };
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

export const senderOf = (env: object): Sender & { call: string; refused: BudgetClient | null } => {
  const { call, sender, guard } = trackedOf(env);
  return { call, refused: guard.refused, ...sender };
};

export const markCounted = (env: object): void => {
  trackedOf(env).guard.counted = true;
};

export const refuse = (env: object, client: BudgetClient): never => {
  trackedOf(env).guard.refused = client;
  throw new RateLimited(passedBudget(client), BUDGET_SECONDS, BUDGET_FIX);
};

const spend = async (env: object, budget: Budget, client: BudgetClient): Promise<void> => {
  if (!(await hasRoom(budget, client))) refuse(env, client);
};

const guardClient = async (env: object, budget: Budget, client: BudgetClient): Promise<void> => {
  if (trackedOf(env).guard.counted) return;
  markCounted(env);
  await spend(env, budget, client);
};

export const guardIngress = (env: BudgetEnv, request: Request): Promise<void> =>
  spend(env, env.EDGE_GUARD, addressOf(request));

export const guardAddress = (env: BudgetEnv, request: Request): Promise<void> =>
  guardClient(env, env.ADDRESS_BUDGET, addressOf(request));

export const guardInstallation = async (
  env: BudgetEnv,
  source: string,
  tenantOf: () => Promise<string | null>,
): Promise<void> => {
  markCounted(env);
  if (!(await hasRoom(env.WEBHOOK_BUDGET, webhookOf(source))))
    refuse(env, webhookOf(source, (await tenantOf()) ?? undefined));
};

const API_BUDGETS = {
  SignIn: "SIGN_IN_BUDGET",
  Device: "DEVICE_BUDGET",
  Session: "SESSION_BUDGET",
  Turn: "SESSION_BUDGET",
} as const;

export const guardCaller = async (
  env: BudgetEnv,
  tenantId: string,
  clientKind: keyof typeof API_BUDGETS,
  clientId: string,
): Promise<void> => {
  const { guard, call } = trackedOf(env);
  if (guard.counted) return;
  const client = { tenantId, clientKind, clientId };
  await (call === "POST /mcp"
    ? guardClient(env, env.MCP_BUDGET, { endpoint: "McpServer", ...client })
    : guardClient(env, env[API_BUDGETS[clientKind]], { endpoint: "ControlPlaneApi", ...client }));
  await spend(env, env.TENANT_LIMIT, { endpoint: "Tenant", ...client });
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

export const nameTurn = (env: BudgetEnv, tenantId: string, turnId: string): Promise<void> => {
  nameSender(env, { tenantId, turnId });
  return guardCaller(env, tenantId, "Turn", turnId);
};
