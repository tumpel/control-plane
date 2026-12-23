import type { AdmissionRefusedSchema, AdmitBudgetsSchema, AdmitSenderSchema } from "@tumpel/schemas";
import type { z } from "zod";
import { idOf, passedHard, type SignedInClient } from "./client-rate.ts";
import { BodyRefused } from "./http.ts";
import type { SignedInCaller } from "./identity.ts";
import type { RateLimitKind } from "./limits.ts";
import { type TenantNamespace, tenantApi } from "./tenant-api.ts";

export type EdgeGuard = { limit(options: { key: string }): Promise<{ success: boolean }> };
export type AdmissionRefused = z.infer<typeof AdmissionRefusedSchema>;
type AdmitSender = z.infer<typeof AdmitSenderSchema>;
type AdmitBudgets = z.infer<typeof AdmitBudgetsSchema>;

type GuardedEnv = { EDGE_GUARD: EdgeGuard };
type AdmittingEnv = GuardedEnv & { TENANT: TenantNamespace };

const EDGE_WINDOW_SECONDS = 60;

export class RateLimited extends Error {
  readonly retryAfterSeconds: number;

  constructor(message: string, retryAfterSeconds: number) {
    super(message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

type Sender = { tenantId?: string; client?: SignedInClient; turnId?: string };

type Tracked = { call: string; refusedBody: Response | null; sender: Sender; guard: { counted: boolean } };

const UNROUTED = "Unrouted";

const requests = new WeakMap<object, Tracked>();

export const tracked = <E extends object>(env: E): E => {
  const own = { ...env };
  requests.set(own, { call: UNROUTED, refusedBody: null, sender: {}, guard: { counted: false } });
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

export const senderOf = (env: object): Sender & { call: string } => {
  const { call, sender } = trackedOf(env);
  return { call, ...sender };
};

export const guardEdge = async (env: GuardedEnv, key: string): Promise<void> => {
  const { guard } = trackedOf(env);
  if (guard.counted) return;
  guard.counted = true;
  const { success } = await env.EDGE_GUARD.limit({ key });
  if (success) return;
  throw new RateLimited(
    `This sender passed the fixed limit that protects the platform. Nothing of this request was written. Send it again after ${EDGE_WINDOW_SECONDS} seconds.`,
    EDGE_WINDOW_SECONDS,
  );
};

export const guardAddress = (env: GuardedEnv, request: Request): Promise<void> =>
  guardEdge(env, `address ${request.headers.get("cf-connecting-ip")}`);

export const nameOpenCall = (
  env: GuardedEnv,
  request: Request,
  matched: RegExpExecArray | null = null,
): Promise<void> => {
  nameCall(env, request, matched);
  return guardAddress(env, request);
};

export const nameCaller = (env: GuardedEnv, { tenantId, client, origin }: SignedInCaller): Promise<void> => {
  nameSender(env, { tenantId, client, ...(origin.kind === "Turn" ? { turnId: origin.turnId } : {}) });
  return guardEdge(env, `${client.kind} ${idOf(client)}`);
};

export const secondsUntil = (at: string): number => Math.max(1, Math.ceil((Date.parse(at) - Date.now()) / 1000));

export const rateRefused = ({ client, limit, hard, retryAt }: AdmissionRefused): RateLimited => {
  const seconds = secondsUntil(retryAt);
  return new RateLimited(
    `${passedHard(client, limit, hard)}. Nothing of this request was written. Send it again after ${seconds} ${seconds === 1 ? "second" : "seconds"}.`,
    seconds,
  );
};

const RECOVERY_CALL = "POST /ops/recovery";

const READING_CALLS: ReadonlySet<string> = new Set([
  "POST /v1/turns/{turnId}/steer-inbox",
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
  await guardEdge(env, `turn ${turnId}`);
  await admitCall(env, tenantId, { kind: "Turn", turnId });
};

export const admitDelivery = (env: AdmittingEnv, tenantId: string, source: string, event: string): Promise<void> =>
  admit(env, tenantId, { kind: "Webhook", source }, { call: event, kind: "WebhookDeliveries", budgets: "All" });
