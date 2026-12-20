import {
  type ConnectorDeliveredInputSchema,
  ConnectorDeliveryHeadersSchema,
  ConnectorPathSchema,
  RecallWakeRefusalSchema,
  TenantSchema,
} from "@tumpel/schemas";
import { and, eq, notExists, sql } from "drizzle-orm";
import { Webhook, WebhookVerificationError } from "standardwebhooks";
import { z } from "zod";
import { boundedTo } from "./bounded-detail.ts";
import { TenantConnectorWebhooks } from "./connector-webhooks.ts";
import { tenants } from "./db/central-schema.ts";
import { centralDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { fromBase64, toBase64 } from "./envelope.ts";
import { noContent, problem } from "./http.ts";
import type { Env } from "./index.ts";
import { sendFailure } from "./sessions.ts";
import { apiOriginOf } from "./settings.ts";
import { tenantApi } from "./tenant-api.ts";
import type { RecallAccount } from "./tenant-connectors.ts";
import type { Claim } from "./tenant-sessions.ts";

const RECALL_WEBHOOK_ROOT = "/v1/recall/webhook";
const RECALL_WEBHOOK_ROUTE = new RegExp(`^${RECALL_WEBHOOK_ROOT}/([^/]+)/([^/]+)$`);
const RecallWebhookPathSchema = TenantSchema.pick({ tenantId: true }).extend(ConnectorPathSchema.shape);

const recallWebhookPath = (tenantId: string, connectorId: string): string =>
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
  const headers = ConnectorDeliveryHeadersSchema.safeParse({
    webhookId: request.headers.get("webhook-id"),
    timestamp: request.headers.get("webhook-timestamp"),
    signature: request.headers.get("webhook-signature"),
  });
  if (!headers.success) return signatureRefused();
  const body = toBase64(new Uint8Array(await request.arrayBuffer()));
  const { accepted } = await tenantApi(env.TENANT, tenantId).call("connectorDelivered", {
    tenantId,
    connectorId,
    body,
    headers: headers.data,
    now: Date.now(),
  });
  return accepted ? noContent() : signatureRefused();
};

export const isRecallWebhook = (pathname: string): boolean => RECALL_WEBHOOK_ROUTE.test(pathname);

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
  "item.decided",
  "thread.withdrawn",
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

type RecallWorkEvent = z.infer<typeof RecallWorkEventSchema>;
type RecallRegistration = z.infer<typeof RecallRegistrationSchema>;

const recallRequest = async (url: URL, accessToken: string, method: string, body?: string): Promise<Response> => {
  const headers = new Headers({ authorization: `Bearer ${accessToken}` });
  if (body !== undefined) headers.set("content-type", "application/json");
  const response = await fetch(url, { method, headers, body, redirect: "manual" });
  if (!response.ok) throw new Error(`recall ${method} ${url.href} returned HTTP ${response.status}`);
  return response;
};

const registerRecallWebhook = async (origin: string, accessToken: string, url: string): Promise<RecallRegistration> => {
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

const deleteRecallWebhook = async (origin: string, accessToken: string, webhookId: string): Promise<void> => {
  await recallRequest(new URL(`/v2/webhooks/${encodeURIComponent(webhookId)}`, origin), accessToken, "DELETE");
};

const readRecallEvents = async (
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

const recallPrompt = (event: RecallWorkEvent): string => {
  const { actor, items, threads, projectId, type, seq } = event;
  const subjects = [...items, ...threads.map((id) => `thread ${id}`), ...(projectId === undefined ? [] : [projectId])];
  const subject = subjects.length === 0 ? "" : ` on ${subjects.join(", ")}`;
  return `recall: ${type}${subject} by ${actor.kind} ${JSON.stringify(actor.id)} (event ${seq}). Read it with recall_work_item / recall_inbox_thread and act if it concerns you.`;
};

export abstract class TenantRecallWebhooks extends TenantConnectorWebhooks {
  protected async readRecallAccount(origin: string, accessToken: string): Promise<RecallAccount> {
    const response = await recallRequest(new URL("/v2/me", origin), accessToken, "GET");
    const account = RecallAccountSchema.safeParse(await response.json());
    if (!account.success) throw new Error(`recall account check at ${origin} returned no valid account id`);
    return { origin, accountId: account.data.accountId };
  }

  protected async connectorDelivered({
    tenantId,
    connectorId,
    body,
    headers,
  }: z.infer<typeof ConnectorDeliveredInputSchema>): Promise<boolean> {
    const { recallWebhooks } = tenantSchema;
    const registered = durableDb(this.ctx.storage, tenantSchema)
      .select({ secret: recallWebhooks.secret })
      .from(recallWebhooks)
      .where(eq(recallWebhooks.connectorId, connectorId))
      .get();
    if (registered === undefined) return false;
    const signed = {
      "webhook-id": headers.webhookId,
      "webhook-timestamp": headers.timestamp,
      "webhook-signature": headers.signature,
    };
    try {
      new Webhook(registered.secret).verify(fromBase64(body), signed, { jsonParse: false });
    } catch (error) {
      if (error instanceof WebhookVerificationError) return false;
      throw error;
    }
    await this.catchUpRecall(tenantId, connectorId);
    return true;
  }

  private async recallAccessToken(connectorId: string): Promise<string> {
    const served = await this.connectorToken(connectorId, Date.now());
    if (served.kind === "Served") return served.token.accessToken;
    const detail =
      served.kind === "RefreshFailed" ? served.detail : `connector ${connectorId} has no usable credential`;
    throw new Error(`recall access token failed because ${detail}`);
  }

  protected async attachRecallWebhook(
    tenantId: string,
    connectorId: string,
    account: RecallAccount,
    connectedAt: number,
  ): Promise<void> {
    const accessToken = await this.recallAccessToken(connectorId);
    const callback = new URL(recallWebhookPath(tenantId, connectorId), apiOriginOf(this.env));
    const registration = await registerRecallWebhook(account.origin, accessToken, callback.href);
    const { recallWebhooks } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const removed = this.ctx.storage.transactionSync(() => {
      if (this.connectorConnectedAt(connectorId) !== connectedAt) return registration.id;
      const previous = db
        .select({ webhookId: recallWebhooks.webhookId })
        .from(recallWebhooks)
        .where(eq(recallWebhooks.connectorId, connectorId))
        .get();
      const saved = { ...account, webhookId: registration.id, secret: registration.secret };
      db.insert(recallWebhooks)
        .values({ connectorId, ...saved, cursor: 0 })
        .onConflictDoUpdate({ target: recallWebhooks.connectorId, set: saved })
        .run();
      return previous?.webhookId;
    });
    if (removed !== undefined) await deleteRecallWebhook(account.origin, accessToken, removed);
    if (removed !== registration.id && this.connectorConnectedAt(connectorId) === connectedAt) {
      await this.catchUpRecall(tenantId, connectorId);
    }
  }

  protected async catchUpRecall(tenantId: string, connectorId: string): Promise<void> {
    const { recallWebhooks, recallWakes, sessionConnectors, sessions } = tenantSchema;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const connector = this.connectorRow(connectorId);
    if (connector === null) return;
    const registration = db
      .select({ webhookId: recallWebhooks.webhookId, cursor: recallWebhooks.cursor })
      .from(recallWebhooks)
      .where(eq(recallWebhooks.connectorId, connectorId))
      .get();
    if (registration === undefined) return;
    const accessToken = await this.recallAccessToken(connectorId);
    const { webhookId, cursor } = registration;
    const events = await readRecallEvents(new URL(connector.url).origin, accessToken, webhookId, cursor);
    for (const event of events) {
      const ids = event.sessions.flatMap(({ providerSessionId }) =>
        providerSessionId === undefined ? [] : [providerSessionId],
      );
      const pending = db
        .select({ sessionId: sessions.sessionId, principalId: sessions.principalId })
        .from(sessions)
        .innerJoin(sessionConnectors, eq(sessionConnectors.sessionId, sessions.sessionId))
        .where(
          and(
            eq(sessionConnectors.connectorId, connectorId),
            sql`${sessions.sessionId} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`,
            notExists(
              db
                .select({ seq: recallWakes.seq })
                .from(recallWakes)
                .where(
                  and(
                    eq(recallWakes.connectorId, connectorId),
                    eq(recallWakes.seq, event.seq),
                    eq(recallWakes.sessionId, sessions.sessionId),
                  ),
                ),
            ),
          ),
        );
      const targets = pending.all();
      const hosts = targets.length === 0 ? [] : await this.hostRecords(tenantId);
      const prompt = recallPrompt(event);
      for (const { sessionId, principalId } of targets) {
        const now = Date.now();
        const key = { connectorId, seq: event.seq, sessionId };
        const target = () =>
          db
            .select({ state: sessions.state })
            .from(sessions)
            .innerJoin(sessionConnectors, eq(sessionConnectors.sessionId, sessions.sessionId))
            .where(and(eq(sessionConnectors.connectorId, connectorId), eq(sessions.sessionId, sessionId)))
            .get();
        const record = (refusal: string | null): boolean =>
          db
            .insert(recallWakes)
            .values({ ...key, refusal })
            .onConflictDoNothing()
            .returning({ seq: recallWakes.seq })
            .get() !== undefined;
        const claim: Claim = () =>
          target() === undefined ? { kind: "NotFound" } : record(null) ? null : { kind: "NotFound" };
        const sent = await this.sendTurn(
          tenantId,
          sessionId,
          { prompt },
          { kind: "Person", principalId },
          hosts,
          now,
          claim,
        );
        if (sent.kind === "Sent") continue;
        const session = await this.readSession(tenantId, sessionId);
        if (session === null) continue;
        const { code, detail, fix } = sendFailure(sent, sessionId, session, hosts).problem;
        const refusal = {
          code,
          detail: boundedTo(RecallWakeRefusalSchema.shape.detail.maxLength, `${detail}. ${fix}`),
        };
        this.ctx.storage.transactionSync(() => {
          if (target() === undefined || !record(JSON.stringify(refusal))) return;
          this.appendEvent({ event: "RecallWakeRefused", sessionId, seq: event.seq, type: event.type, refusal }, now);
        });
      }
      const advanced = db
        .update(recallWebhooks)
        .set({ cursor: sql`MAX(${recallWebhooks.cursor}, ${event.seq})` })
        .where(and(eq(recallWebhooks.connectorId, connectorId), notExists(pending)))
        .returning({ cursor: recallWebhooks.cursor })
        .get();
      if (advanced === undefined) return;
    }
  }
}
