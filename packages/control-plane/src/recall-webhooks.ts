import { ConnectorPathSchema, TenantSchema } from "@tumpel/schemas";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { tenants } from "./db/central-schema.ts";
import { centralDb } from "./db/client.ts";
import { noContent, problem } from "./http.ts";
import type { Env } from "./index.ts";

const RECALL_WEBHOOK_ROOT = "/v1/recall/webhook";
const RECALL_WEBHOOK_ROUTE = new RegExp(`^${RECALL_WEBHOOK_ROOT}/([^/]+)/([^/]+)$`);
const RecallWebhookPathSchema = TenantSchema.pick({ tenantId: true }).extend(ConnectorPathSchema.shape);

export const recallWebhookPath = (tenantId: string, connectorId: string): string =>
  `${RECALL_WEBHOOK_ROOT}/${encodeURIComponent(tenantId)}/${encodeURIComponent(connectorId)}`;

const signatureRefused = (): Response =>
  problem(401, {
    code: "SignedOut",
    title: "Webhook signature refused",
    detail: "The delivery does not match the connector's recall webhook registration",
    fix: "Send the delivery from the registered recall webhook",
  });

export const handleRecallWebhook = async (request: Request, url: URL, env: Env): Promise<Response | null> => {
  if (request.method !== "POST") return null;
  const route = RECALL_WEBHOOK_ROUTE.exec(url.pathname);
  if (route === null) return null;
  const path = RecallWebhookPathSchema.safeParse({ tenantId: route[1], connectorId: route[2] });
  if (!path.success) return signatureRefused();
  const { tenantId, connectorId } = path.data;
  const tenant = await centralDb(env.DB)
    .select({ tenantId: tenants.tenantId })
    .from(tenants)
    .where(eq(tenants.tenantId, tenantId))
    .get();
  if (tenant === undefined) return signatureRefused();
  const headers = {
    "webhook-id": request.headers.get("webhook-id") ?? "",
    "webhook-timestamp": request.headers.get("webhook-timestamp") ?? "",
    "webhook-signature": request.headers.get("webhook-signature") ?? "",
  };
  const body = new Uint8Array(await request.arrayBuffer());
  const accepted = await env.TENANT.getByName(tenantId).receiveRecallWebhook(connectorId, body, headers);
  return accepted ? noContent() : signatureRefused();
};

const RECALL_EVENTS = [
  "item.created",
  "item.assigned",
  "item.edited",
  "item.transitioned",
  "item.placed",
  "item.noted",
  "item.referenced",
  "item.unreferenced",
  "column.changed",
  "project.changed",
  "session.bound",
  "question.asked",
  "answer.posted",
  "reply.posted",
  "item.decided",
  "thread.withdrawn",
  "thread.archived",
  "thread.deleted",
] as const;

const RecallAccountSchema = z.object({ accountId: z.string() });
const RecallRegistrationSchema = z.object({ id: z.string(), secret: z.string().regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/) });
const RecallWorkEventSchema = z.object({
  seq: z.int().nonnegative(),
  type: z.enum(RECALL_EVENTS),
  actor: z.object({ kind: z.enum(["you", "session", "chat_agent"]), id: z.string() }),
  items: z.array(z.string().regex(/^itm_[0-9a-f]{32}$/)),
  threads: z.array(z.int().positive()),
  projectId: z
    .string()
    .regex(/^prj_[0-9a-f]{32}$/)
    .optional(),
  sessions: z.array(z.object({ providerSessionId: z.string().optional() })),
});
const RecallWorkEventListSchema = z.object({ events: z.array(RecallWorkEventSchema) });

export type RecallAccount = { origin: string; accountId: string };
export type RecallWorkEvent = z.infer<typeof RecallWorkEventSchema>;
type RecallRegistration = z.infer<typeof RecallRegistrationSchema>;

const recallRequest = async (url: URL, accessToken: string, method: string, body?: string): Promise<Response> => {
  const headers = new Headers({ authorization: `Bearer ${accessToken}` });
  if (body !== undefined) headers.set("content-type", "application/json");
  const response = await fetch(url, { method, headers, body, redirect: "error" });
  if (!response.ok) throw new Error(`recall ${method} ${url.href} returned HTTP ${response.status}`);
  return response;
};

export const readRecallAccount = async (origin: string, accessToken: string): Promise<RecallAccount> => {
  const response = await recallRequest(new URL("/v2/me", origin), accessToken, "GET");
  const account = RecallAccountSchema.safeParse(await response.json());
  if (!account.success) throw new Error(`recall account check at ${origin} returned no valid account id`);
  return { origin, accountId: account.data.accountId };
};

export const registerRecallWebhook = async (
  origin: string,
  accessToken: string,
  url: string,
): Promise<RecallRegistration> => {
  const response = await recallRequest(
    new URL("/v2/webhooks", origin),
    accessToken,
    "POST",
    JSON.stringify({ url, events: RECALL_EVENTS }),
  );
  const registered = RecallRegistrationSchema.safeParse(await response.json());
  if (!registered.success) throw new Error(`recall webhook registration at ${origin} returned no valid id or secret`);
  return registered.data;
};

export const deleteRecallWebhook = async (origin: string, accessToken: string, webhookId: string): Promise<void> => {
  await recallRequest(new URL(`/v2/webhooks/${encodeURIComponent(webhookId)}`, origin), accessToken, "DELETE");
};

export const readRecallEvents = async (
  origin: string,
  accessToken: string,
  webhookId: string,
  cursor: number,
): Promise<RecallWorkEvent[]> => {
  const url = new URL(`/v2/webhooks/${encodeURIComponent(webhookId)}/events`, origin);
  url.searchParams.set("after", String(cursor));
  const response = await recallRequest(url, accessToken, "GET");
  const read = RecallWorkEventListSchema.safeParse(await response.json());
  if (!read.success) throw new Error(`recall webhook ${webhookId} at ${origin} returned invalid work events`);
  return read.data.events;
};
