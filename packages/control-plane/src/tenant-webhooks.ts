import {
  type CreateWebhookEndpointInputSchema,
  type WebhookDeliveryStatusSchema,
  WebhookEndpointSchema,
} from "@tumpel/schemas";
import { and, eq, exists } from "drizzle-orm";
import type { z } from "zod";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { newId } from "./id.ts";
import { CREATED_ORDER, keyset, orderedBy, PAGE_LIMIT, pageOf, searched } from "./paging.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import { endOfLog, type NewTenantEvent } from "./tenant-events.ts";
import { TenantSubscriptions } from "./tenant-subscriptions.ts";

export type WebhookEndpoint = z.infer<typeof WebhookEndpointSchema>;
type WebhookEndpointCreate = z.infer<typeof CreateWebhookEndpointInputSchema>["endpoint"];
type WebhookDeliveryStatus = z.infer<typeof WebhookDeliveryStatusSchema>;

const { webhookEndpointEvents, webhookEndpoints, webhookFailings } = tenantSchema;
type TenantDb = DurableDb<typeof tenantSchema>;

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
  private readonly webhookWakes = new Map<string, number>();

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
    this.ctx.storage.transactionSync(() => {
      db.insert(webhookEndpoints)
        .values({ webhookEndpointId, url: endpoint.url, startEventId: endOfLog(this.ctx.storage), createdAt: now })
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
    this.ctx.storage.transactionSync(() => {
      db.delete(webhookFailings).where(eq(webhookFailings.webhookEndpointId, webhookEndpointId)).run();
      if (status.delivery === "Delivering") return;
      db.insert(webhookFailings)
        .values({ webhookEndpointId, detail: status.detail, failingSince: status.failingSince })
        .run();
    });
  }

  protected override appendEvent(event: NewTenantEvent, now: number): number {
    const eventId = super.appendEvent(event, now);
    const wakes = durableDb(this.ctx.storage, tenantSchema)
      .select({ webhookEndpointId: webhookEndpoints.webhookEndpointId, startEventId: webhookEndpoints.startEventId })
      .from(webhookEndpoints)
      .innerJoin(webhookEndpointEvents, eq(webhookEndpointEvents.webhookEndpointId, webhookEndpoints.webhookEndpointId))
      .where(eq(webhookEndpointEvents.event, event.event))
      .orderBy(webhookEndpoints.createdAt, webhookEndpoints.webhookEndpointId)
      .all();
    for (const wake of wakes) this.webhookWakes.set(wake.webhookEndpointId, wake.startEventId);
    return eventId;
  }

  protected takeWebhookWakes(): { webhookEndpointId: string; cursorEventId: number }[] {
    const wakes = [...this.webhookWakes].map(([webhookEndpointId, cursorEventId]) => ({
      webhookEndpointId,
      cursorEventId,
    }));
    this.webhookWakes.clear();
    return wakes;
  }
}
