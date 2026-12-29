import {
  ConnectorDeliveryHeadersSchema,
  ConnectorPathSchema,
  RecallWakeRefusalSchema,
  TenantSchema,
} from "@tumpel/schemas";
import { eq, sql } from "drizzle-orm";
import { Webhook, WebhookVerificationError } from "standardwebhooks";
import { z } from "zod";
import { boundedTo } from "./bounded-detail.ts";
import { TenantConnectorWebhooks } from "./connector-webhooks.ts";
import { tenants } from "./db/central-schema.ts";
import { centralDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { fromBase64, toBase64 } from "./envelope.ts";
import { noContent, problem, withTimeout } from "./http.ts";
import type { Env } from "./index.ts";
import { type AdmissionRefused, guardWebhook, nameCall, rateRefused } from "./rate-limit.ts";
import { sendFailure } from "./sessions.ts";
import { apiOriginOf } from "./settings.ts";
import {
  ADMISSION_TENANT_API_VERSION,
  type TenantInput,
  type TenantLimitRefusal,
  type TenantResult,
  tenantApi,
} from "./tenant-api.ts";
import type { RecallAccount } from "./tenant-connectors.ts";
import type { SessionDetails, SessionRecord } from "./tenant-records.ts";
import type { Claim } from "./tenant-sessions.ts";
import { within } from "./within.ts";

const RECALL_WEBHOOK_ROOT = "/v1/recall/webhook";
const RECALL_WEBHOOK_ROUTE = new RegExp(`^${RECALL_WEBHOOK_ROOT}/(?<tenantId>[^/]+)/(?<connectorId>[^/]+)$`, "d");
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
  nameCall(env, request, route);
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
  const delivery = { connectorId, body, headers: headers.data };
  const verifying = env.TENANT.getByName(tenantId).verifiesDelivery(delivery);
  if (!(await within(REQUEST_TIMEOUT_MS, "the tenant", verifying))) return signatureRefused();
  await guardWebhook(env, `connector ${connectorId}`, async () => tenantId);
  const { accepted, refused } = await tenantApi(env.TENANT, tenantId).call("connectorDelivered", {
    tenantId,
    ...delivery,
    now: Date.now(),
  });
  if (refused !== undefined) throw rateRefused(refused);
  return accepted ? noContent() : signatureRefused();
};

type SignedDelivery = Pick<TenantInput<"connectorDelivered">, "connectorId" | "body" | "headers">;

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

const REQUEST_TIMEOUT_MS = 10_000;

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

const recallRequest = (url: URL, accessToken: string, method: string, body?: string): Promise<string> =>
  withTimeout(REQUEST_TIMEOUT_MS, async (signal) => {
    const headers = new Headers({ authorization: `Bearer ${accessToken}` });
    if (body !== undefined) headers.set("content-type", "application/json");
    const response = await fetch(url, { method, headers, body, redirect: "manual", signal });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`recall ${method} ${url.href} returned HTTP ${response.status}`);
    }
    return response.text();
  });

const registerRecallWebhook = async (origin: string, accessToken: string, url: string): Promise<RecallRegistration> => {
  const text = await recallRequest(
    new URL("/v2/webhooks", origin),
    accessToken,
    "POST",
    JSON.stringify({ url, events: RECALL_EVENTS }),
  );
  const registered = RecallRegistrationSchema.safeParse(JSON.parse(text));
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
  const text = await recallRequest(url, accessToken, "GET");
  const read = RecallWorkEventListSchema.safeParse(JSON.parse(text));
  if (!read.success) throw new Error(`recall webhook ${webhookId} at ${origin} returned invalid work events`);
  return read.data.events;
};

const recallPrompt = (event: RecallWorkEvent): string => {
  const { actor, items, threads, projectId, type, seq } = event;
  const subjects = [...items, ...threads.map((id) => `thread ${id}`), ...(projectId === undefined ? [] : [projectId])];
  const subject = subjects.length === 0 ? "" : ` on ${subjects.join(", ")}`;
  return `recall: ${type}${subject} by ${actor.kind} ${JSON.stringify(actor.id)} (event ${seq}). Read it with recall_work_item / recall_inbox_thread and act if it concerns you.`;
};

const wokenBy = ({ recallWakes }: SessionDetails, connectorId: string, seq: number): boolean =>
  recallWakes.some((wake) => wake.connectorId === connectorId && wake.seq === seq);

export type DeliveryRefused = AdmissionRefused | TenantLimitRefusal;

export abstract class TenantRecallWebhooks extends TenantConnectorWebhooks {
  protected abstract admitDelivery(source: string, call: string, now: number): Promise<DeliveryRefused | null>;

  protected async readRecallAccount(origin: string, accessToken: string): Promise<RecallAccount> {
    const text = await recallRequest(new URL("/v2/me", origin), accessToken, "GET");
    const account = RecallAccountSchema.safeParse(JSON.parse(text));
    if (!account.success) throw new Error(`recall account check at ${origin} returned no valid account id`);
    return { origin, accountId: account.data.accountId };
  }

  verifiesDelivery({ connectorId, body, headers }: SignedDelivery): boolean {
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
    return true;
  }

  protected async connectorDelivered(
    { tenantId, now, ...delivery }: TenantInput<"connectorDelivered">,
    tenantApiVersion: number,
  ): Promise<TenantResult<"connectorDelivered"> | TenantLimitRefusal> {
    if (!this.verifiesDelivery(delivery)) return { accepted: false };
    const { connectorId } = delivery;
    const refused =
      tenantApiVersion < ADMISSION_TENANT_API_VERSION
        ? null
        : await this.admitDelivery(`connector ${connectorId}`, "webhook delivery", now);
    if (refused !== null) return "refusal" in refused ? refused : { accepted: true, refused };
    await this.catchUpRecall(tenantId, connectorId);
    return { accepted: true };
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
    const removed = this.records.transaction(() => {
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
    const { recallWebhooks } = tenantSchema;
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
      const pending = (): SessionRecord[] =>
        this.records
          .sessions(ids)
          .filter(
            ({ details }) => details.connectorIds.includes(connectorId) && !wokenBy(details, connectorId, event.seq),
          );
      const targets = pending();
      const hosts = targets.length === 0 ? [] : await this.hostRecords(tenantId);
      const prompt = recallPrompt(event);
      for (const { sessionId } of targets) {
        const now = Date.now();
        const record = (refusal?: Record<string, unknown>): boolean => {
          const details = this.records.session(sessionId)?.details;
          if (!details?.connectorIds.includes(connectorId) || wokenBy(details, connectorId, event.seq)) return false;
          const wake = { connectorId, seq: event.seq, ...(refusal === undefined ? {} : { refusal }) };
          this.records.updateSession(sessionId, { details: { recallWakes: [...details.recallWakes, wake] } });
          return true;
        };
        const claim: Claim = () => (record() ? null : { kind: "NotFound" });
        const sent = await this.sendTurn(tenantId, sessionId, { prompt }, { kind: "ControlPlane" }, hosts, now, claim);
        if (sent.kind === "Sent") continue;
        const session = await this.readSession(tenantId, sessionId);
        if (session === null) continue;
        const { code, detail, fix } = sendFailure(sent, sessionId, session, hosts).problem;
        const refusal = {
          code,
          detail: boundedTo(RecallWakeRefusalSchema.shape.detail.maxLength, `${detail}. ${fix}`),
        };
        this.records.transaction(() => {
          if (!record(refusal)) return;
          this.appendEvent({ event: "RecallWakeRefused", sessionId, seq: event.seq, type: event.type, refusal }, now);
        });
      }
      if (pending().length > 0) return;
      db.update(recallWebhooks)
        .set({ cursor: sql`MAX(${recallWebhooks.cursor}, ${event.seq})` })
        .where(eq(recallWebhooks.connectorId, connectorId))
        .run();
    }
  }
}
