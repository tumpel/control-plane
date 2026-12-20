import { eq } from "drizzle-orm";
import { z } from "zod";
import { advertisedWebhooksDocument, outbound } from "./connector-oauth.ts";
import {
  deleteWebhookRegistration,
  discoverConnectorWebhook,
  registrationDeleteUrl,
} from "./connector-webhook-discovery.ts";
import { durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { seal } from "./envelope.ts";
import type { Fetch } from "./github.ts";
import { apiOriginOf } from "./settings.ts";
import { TenantConnectors } from "./tenant-connectors.ts";

const MAX_ANSWER_BYTES = 256 * 1024;
const CONNECTOR_WEBHOOK_ROOT = "/v1/connector-webhooks";
const RegistrationSchema = z.object({
  id: z.string().min(1),
  secret: z.string().regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/),
});

const { connectorWebhookEvents, connectorWebhookFailures, connectorWebhookRegistrations, connectorWebhooks } =
  tenantSchema;

type Registration = { registrationId: string; deleteUrl: string; secretSealed: string };
type Settled = { events: string[] } & (
  | { kind: "Registered"; registration: Registration }
  | { kind: "Failed"; detail: string }
);

const fetcher: Fetch = (url, init) => fetch(url, init);

const connectorWebhookPath = (tenantId: string, connectorId: string): string =>
  `${CONNECTOR_WEBHOOK_ROOT}/${encodeURIComponent(tenantId)}/${encodeURIComponent(connectorId)}`;

const webhookSecretContext = (connectorId: string): string => `connector/${connectorId}/webhook-secret`;

export abstract class TenantConnectorWebhooks extends TenantConnectors {
  private async webhookAccessToken(connectorId: string): Promise<string> {
    const served = await this.connectorToken(connectorId, Date.now());
    if (served.kind === "Served") return served.token.accessToken;
    const detail =
      served.kind === "RefreshFailed" ? served.detail : `connector ${connectorId} has no usable credential`;
    throw new Error(`the webhook registration of connector ${connectorId} has no access token because ${detail}`);
  }

  protected async attachConnectorWebhook(tenantId: string, connectorId: string, connectedAt: number): Promise<void> {
    const row = this.connectorRow(connectorId);
    if (row === null) return;
    const advertised = await advertisedWebhooksDocument(fetcher, row.url);
    if (advertised === null) return;
    const accessToken = await this.webhookAccessToken(connectorId);
    const settled = await this.registerConnectorWebhook(tenantId, connectorId, row.url, advertised, accessToken);
    const replaced = this.ctx.storage.transactionSync(() => {
      if (
        this.connectorConnectedAt(connectorId) !== connectedAt ||
        this.connectorDisconnectedAt(connectorId) !== undefined
      ) {
        return settled.kind === "Registered" ? settled.registration.deleteUrl : null;
      }
      return this.storeConnectorWebhook(connectorId, connectedAt, settled);
    });
    if (replaced !== null) await deleteWebhookRegistration(fetcher, replaced, accessToken);
  }

  private async registerConnectorWebhook(
    tenantId: string,
    connectorId: string,
    connectorUrl: string,
    advertised: string,
    accessToken: string,
  ): Promise<Settled> {
    const discovered = await discoverConnectorWebhook(fetcher, connectorUrl, advertised);
    if (discovered.kind === "Failed") return { kind: "Failed", events: [], detail: discovered.detail };
    const { events, create, remove } = discovered;
    const url = new URL(connectorWebhookPath(tenantId, connectorId), apiOriginOf(this.env)).href;
    const answer = await outbound(
      fetcher,
      create.href,
      {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({ url, events }),
      },
      MAX_ANSWER_BYTES,
    );
    if (!answer.ok) return { kind: "Failed", events, detail: answer.detail };
    if (answer.status !== 201) {
      return { kind: "Failed", events, detail: `The webhook registration request returned HTTP ${answer.status}` };
    }
    const registered = RegistrationSchema.safeParse(answer.body);
    if (!registered.success) {
      return { kind: "Failed", events, detail: "The webhook registration answered without a valid id and secret" };
    }
    const { id, secret } = registered.data;
    const secretSealed = await seal(await this.dataKey(), secret, webhookSecretContext(connectorId));
    const deleteUrl = registrationDeleteUrl(remove, id);
    return { kind: "Registered", events, registration: { registrationId: id, deleteUrl, secretSealed } };
  }

  private storeConnectorWebhook(connectorId: string, connectedAt: number, settled: Settled): string | null {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const previous = db
      .select({ deleteUrl: connectorWebhookRegistrations.deleteUrl })
      .from(connectorWebhookRegistrations)
      .where(eq(connectorWebhookRegistrations.connectorId, connectorId))
      .get();
    const updatedAt = Date.now();
    db.insert(connectorWebhooks)
      .values({ connectorId, connectedAt, updatedAt })
      .onConflictDoUpdate({ target: connectorWebhooks.connectorId, set: { connectedAt, updatedAt } })
      .run();
    db.delete(connectorWebhookRegistrations).where(eq(connectorWebhookRegistrations.connectorId, connectorId)).run();
    db.delete(connectorWebhookFailures).where(eq(connectorWebhookFailures.connectorId, connectorId)).run();
    db.delete(connectorWebhookEvents).where(eq(connectorWebhookEvents.connectorId, connectorId)).run();
    for (const event of settled.events) db.insert(connectorWebhookEvents).values({ connectorId, event }).run();
    if (settled.kind === "Registered") {
      db.insert(connectorWebhookRegistrations)
        .values({ connectorId, ...settled.registration })
        .run();
    } else {
      db.insert(connectorWebhookFailures).values({ connectorId, detail: settled.detail }).run();
    }
    return previous?.deleteUrl ?? null;
  }
}
