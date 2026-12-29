import {
  type CreateWebhookEndpointInputSchema,
  type WebhookDeliveryStatusSchema,
  WebhookEndpointSchema,
} from "@tumpel/schemas";
import { and, eq, exists, isNotNull } from "drizzle-orm";
import type { z } from "zod";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { newId } from "./id.ts";
import { keyStoreOf } from "./key-store.ts";
import { CREATED_ORDER, keyset, orderedBy, PAGE_LIMIT, pageOf, searched } from "./paging.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import { type NewTenantEvent, tenantEvent } from "./tenant-events.ts";
import { TenantSubscriptions } from "./tenant-subscriptions.ts";
import { SEND_TIMEOUT_MS } from "./tenant-work.ts";
import { webhookSenderName } from "./webhook-sender.ts";
import { signWebhook } from "./webhook-signing.ts";
import { within } from "./within.ts";
import { type CallEnd, type CallWebhook, NOTHING_TO_DO, type NothingToDo, type OutsideCall, taken } from "./work.ts";

export type WebhookEndpoint = z.infer<typeof WebhookEndpointSchema>;
type WebhookEndpointCreate = z.infer<typeof CreateWebhookEndpointInputSchema>["endpoint"];
type WebhookDeliveryStatus = z.infer<typeof WebhookDeliveryStatusSchema>;

const { webhookEndpointEvents, webhookEndpoints, webhookFailings } = tenantSchema;
type TenantDb = DurableDb<typeof tenantSchema>;

const TAKEN_OVER_BY = "webhooksTakenOverBy";

const selectWebhookEndpoints = (db: TenantDb) =>
  db
    .select({
      webhookEndpointId: webhookEndpoints.webhookEndpointId,
      url: webhookEndpoints.url,
      createdAt: webhookEndpoints.createdAt,
      detail: webhookFailings.detail,
      failingSince: webhookFailings.failingSince,
    })
    .from(webhookEndpoints)
    .leftJoin(webhookFailings, eq(webhookFailings.webhookEndpointId, webhookEndpoints.webhookEndpointId));

type WebhookEndpointRow = ReturnType<ReturnType<typeof selectWebhookEndpoints>["all"]>[number];

const toWebhookEndpoint = (db: TenantDb, tenantId: string, row: WebhookEndpointRow): WebhookEndpoint =>
  WebhookEndpointSchema.parse({
    webhookEndpointId: row.webhookEndpointId,
    tenantId,
    url: row.url,
    events: db
      .select({ event: webhookEndpointEvents.event })
      .from(webhookEndpointEvents)
      .where(eq(webhookEndpointEvents.webhookEndpointId, row.webhookEndpointId))
      .orderBy(webhookEndpointEvents.event)
      .all()
      .map(({ event }) => event),
    status:
      row.detail === null
        ? { delivery: "Delivering" }
        : { delivery: "Failing", detail: row.detail, failingSince: row.failingSince },
    createdAt: row.createdAt,
  });

export abstract class TenantWebhooks extends TenantSubscriptions {
  protected listWebhookEndpoints({
    tenantId,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
    event,
  }: TenantInput<"listWebhookEndpoints">): TenantResult<"listWebhookEndpoints"> {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const field = orderedBy(order, CREATED_ORDER);
    const page = keyset(order, webhookEndpoints[field], webhookEndpoints.webhookEndpointId, after);
    const listens =
      event === undefined
        ? undefined
        : exists(
            db
              .select({ event: webhookEndpointEvents.event })
              .from(webhookEndpointEvents)
              .where(
                and(
                  eq(webhookEndpointEvents.webhookEndpointId, webhookEndpoints.webhookEndpointId),
                  eq(webhookEndpointEvents.event, event),
                ),
              ),
          );
    const rows = selectWebhookEndpoints(db)
      .where(and(searched(search, webhookEndpoints.url), listens, page.where))
      .orderBy(...page.orderBy)
      .limit(limit + 1)
      .all();
    const { items, nextCursor } = pageOf(
      rows,
      limit,
      order,
      (row) => ({ id: row.webhookEndpointId, key: row[field] }),
      (row) => toWebhookEndpoint(db, tenantId, row),
    );
    return { endpoints: items, nextCursor };
  }

  protected getWebhookEndpoint(tenantId: string, webhookEndpointId: string): WebhookEndpoint | null {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const row = selectWebhookEndpoints(db).where(eq(webhookEndpoints.webhookEndpointId, webhookEndpointId)).get();
    return row === undefined ? null : toWebhookEndpoint(db, tenantId, row);
  }

  protected createWebhookEndpoint(tenantId: string, endpoint: WebhookEndpointCreate, now: number): WebhookEndpoint {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const webhookEndpointId = newId();
    this.records.transaction(() => {
      db.insert(webhookEndpoints)
        .values({ webhookEndpointId, url: endpoint.url, startEventId: this.records.lastEventId(), createdAt: now })
        .run();
      for (const event of new Set(endpoint.events)) {
        db.insert(webhookEndpointEvents).values({ webhookEndpointId, event }).run();
      }
    });
    const created = this.getWebhookEndpoint(tenantId, webhookEndpointId);
    if (created === null) throw new Error(`webhook endpoint ${webhookEndpointId} vanished while it was read back`);
    return created;
  }

  protected deleteWebhookEndpoint(webhookEndpointId: string): boolean {
    return (
      durableDb(this.ctx.storage, tenantSchema)
        .delete(webhookEndpoints)
        .where(eq(webhookEndpoints.webhookEndpointId, webhookEndpointId))
        .returning({ webhookEndpointId: webhookEndpoints.webhookEndpointId })
        .all().length > 0
    );
  }

  protected setWebhookEndpointStatus(webhookEndpointId: string, status: WebhookDeliveryStatus): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const endpoint = db
      .select({ webhookEndpointId: webhookEndpoints.webhookEndpointId })
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.webhookEndpointId, webhookEndpointId))
      .get();
    if (endpoint === undefined) return;
    this.records.transaction(() => {
      db.delete(webhookFailings).where(eq(webhookFailings.webhookEndpointId, webhookEndpointId)).run();
      if (status.delivery === "Delivering") return;
      db.insert(webhookFailings)
        .values({ webhookEndpointId, detail: status.detail, failingSince: status.failingSince })
        .run();
    });
  }

  protected async takeOverWebhooks(tenantId: string, before: string | undefined, versionId: string): Promise<void> {
    const { kv } = this.ctx.storage;
    if (kv.get<string>(TAKEN_OVER_BY) !== before) {
      const refused = selectWebhookEndpoints(durableDb(this.ctx.storage, tenantSchema))
        .where(isNotNull(webhookFailings.failingSince))
        .all();
      await Promise.all(refused.map(({ webhookEndpointId }) => this.takeOverWebhook(tenantId, webhookEndpointId)));
    }
    kv.put(TAKEN_OVER_BY, versionId);
  }

  private async takeOverWebhook(tenantId: string, webhookEndpointId: string): Promise<void> {
    const sender = this.env.WEBHOOKS.getByName(webhookSenderName(tenantId, webhookEndpointId));
    const sentUpTo = await within(SEND_TIMEOUT_MS, "the webhook sender", sender.sentUpTo());
    const endpoint = this.getWebhookEndpoint(tenantId, webhookEndpointId);
    if (sentUpTo === null || endpoint === null) return;
    for (const { eventId } of this.records.eventsAfter(sentUpTo, endpoint.events))
      this.work.add(`${webhookEndpointId}/${eventId}`, { type: "CallWebhook", webhookEndpointId, eventId });
  }

  protected override callListeners(eventId: number, { event }: NewTenantEvent): void {
    const listening = durableDb(this.ctx.storage, tenantSchema)
      .select({ webhookEndpointId: webhookEndpointEvents.webhookEndpointId })
      .from(webhookEndpointEvents)
      .where(eq(webhookEndpointEvents.event, event))
      .all();
    for (const { webhookEndpointId } of listening)
      this.work.add(`${webhookEndpointId}/${eventId}`, { type: "CallWebhook", webhookEndpointId, eventId });
  }

  protected async webhookCall(
    tenantId: string,
    { webhookEndpointId, eventId }: CallWebhook,
  ): Promise<OutsideCall | NothingToDo> {
    const endpoint = this.getWebhookEndpoint(tenantId, webhookEndpointId);
    const [event] = this.records.eventPage(eventId - 1, {}, 1);
    if (endpoint === null || event?.eventId !== eventId) return NOTHING_TO_DO;
    const body = JSON.stringify(tenantEvent(tenantId, event));
    const headers = {
      "content-type": "application/json",
      "tumpel-event-id": String(eventId),
      "tumpel-signature": await signWebhook(keyStoreOf(this.env), tenantId, body),
    };
    return { kind: "OutsideCall", url: endpoint.url, headers, body: new Uint8Array(new TextEncoder().encode(body)) };
  }

  protected webhookCallEnded(tenantId: string, { webhookEndpointId, eventId }: CallWebhook, end: CallEnd): void {
    const endpoint = this.getWebhookEndpoint(tenantId, webhookEndpointId);
    if (endpoint === null) return;
    const failing = endpoint.status.delivery === "Failing";
    if (taken(end)) {
      if (failing) this.setWebhookEndpointStatus(webhookEndpointId, { delivery: "Delivering" });
      return;
    }
    const detail = end.kind === "Answered" ? `HTTP ${end.status}` : end.detail;
    console.error(
      `WebhookDeliveryFailed: webhook endpoint ${webhookEndpointId} of tenant ${tenantId} did not take event ${eventId}: ${detail}`,
    );
    if (failing) return;
    const failingSince = new Date().toISOString();
    this.setWebhookEndpointStatus(webhookEndpointId, { delivery: "Failing", detail, failingSince });
  }
}
