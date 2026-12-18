import { buildPushPayload } from "@block65/webcrypto-web-push";
import {
  type CreatePushSubscriptionInputSchema,
  PushNotificationSchema,
  PushSubscriptionSchema,
  TenantEventSchema,
} from "@tumpel/schemas";
import { v5 as uuidV5 } from "uuid";
import type { z } from "zod";
import { errorOf } from "./backoff.ts";
import { fromBase64, seal, unseal } from "./envelope.ts";
import { githubRepository } from "./github.ts";
import type { NewTenantEvent } from "./tenant-events.ts";
import { TenantTriggers } from "./tenant-triggers.ts";

export type PushSubscription = z.infer<typeof PushSubscriptionSchema>;
type PushSubscriptionCreate = z.infer<typeof CreatePushSubscriptionInputSchema>["subscription"];

type PushSubscriptionRow = {
  push_subscription_id: string;
  principal_id: string;
  endpoint: string;
  created_at: number;
  events: string;
  failure_event_id: number | null;
  failure_detail: string | null;
  failure_failed_at: number | null;
};

type PushWakeRow = {
  event_id: number;
  push_subscription_id: string;
  endpoint: string;
  p256dh: string;
  auth_sealed: string;
  payload: string;
  event_created_at: number;
  repository: string;
};

const PUSH_SUBSCRIPTION_SELECT = `SELECT p.push_subscription_id, p.principal_id, p.endpoint, p.created_at,
  (SELECT json_group_array(event) FROM (SELECT event FROM push_subscription_events
    WHERE push_subscription_id = p.push_subscription_id ORDER BY event)) AS events,
  f.event_id AS failure_event_id, f.detail AS failure_detail, f.failed_at AS failure_failed_at
  FROM push_subscriptions AS p
  LEFT JOIN push_delivery_failures AS f ON f.push_subscription_id = p.push_subscription_id`;
const PUSH_SUBSCRIPTION_NAMESPACE = uuidV5("tumpel:push-subscription", uuidV5.URL);
const PUSH_TTL_SECONDS = 86_400;

const authContext = (pushSubscriptionId: string): string => `push-subscription/${pushSubscriptionId}/auth`;

export const importP256dh = (p256dh: string): Promise<CryptoKey> =>
  crypto.subtle.importKey(
    "raw",
    fromBase64(`${p256dh.replaceAll("-", "+").replaceAll("_", "/")}=`),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

let loadedVapidPrivateKey: { pem: string; key: string } | undefined;

const vapidPrivateKey = async (pem: string): Promise<string> => {
  if (loadedVapidPrivateKey?.pem === pem) return loadedVapidPrivateKey.key;
  const body = pem.match(
    new RegExp(`^-----BEGIN ${"PRIVATE KEY"}-----\\s+([A-Za-z0-9+/=\\s]+)-----END ${"PRIVATE KEY"}-----\\s*$`),
  )?.[1];
  if (body === undefined)
    throw new Error("VAPID_PRIVATE_KEY is not a PKCS#8 PEM private key; replace the VAPID configuration");
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    fromBase64(body.replaceAll(/\s/g, "")),
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign"],
  );
  const exported = await crypto.subtle.exportKey("jwk", privateKey);
  if (exported instanceof ArrayBuffer || exported.d === undefined) {
    throw new Error("VAPID_PRIVATE_KEY does not hold a P-256 private key; replace the VAPID configuration");
  }
  loadedVapidPrivateKey = { pem, key: exported.d };
  return exported.d;
};

const iso = (epochMs: number): string => new Date(epochMs).toISOString();

const toPushSubscription = (tenantId: string, row: PushSubscriptionRow): PushSubscription =>
  PushSubscriptionSchema.parse({
    pushSubscriptionId: row.push_subscription_id,
    tenantId,
    principalId: row.principal_id,
    endpoint: row.endpoint,
    events: JSON.parse(row.events),
    status:
      row.failure_event_id === null || row.failure_detail === null || row.failure_failed_at === null
        ? { delivery: "Delivering" }
        : {
            delivery: "Failed",
            eventId: row.failure_event_id,
            detail: row.failure_detail,
            failedAt: iso(row.failure_failed_at),
          },
    createdAt: row.created_at,
  });

export abstract class TenantPushSubscriptions extends TenantTriggers {
  private readonly pushEventIds: number[] = [];

  protected listPushSubscriptions(tenantId: string, principalId: string): PushSubscription[] {
    return this.ctx.storage.sql
      .exec<PushSubscriptionRow>(
        `${PUSH_SUBSCRIPTION_SELECT} WHERE p.principal_id = ? ORDER BY p.created_at, p.push_subscription_id`,
        principalId,
      )
      .toArray()
      .map((row) => toPushSubscription(tenantId, row));
  }

  protected async createPushSubscription(
    tenantId: string,
    principalId: string,
    create: PushSubscriptionCreate,
    now: number,
  ): Promise<PushSubscription> {
    await importP256dh(create.keys.p256dh);
    const sql = this.ctx.storage.sql;
    const pushSubscriptionId = uuidV5(create.endpoint, PUSH_SUBSCRIPTION_NAMESPACE);
    const authSealed = await seal(await this.dataKey(), create.keys.auth, authContext(pushSubscriptionId));
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        `INSERT INTO push_subscriptions
          (push_subscription_id, principal_id, endpoint, p256dh, auth_sealed, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (endpoint) DO UPDATE SET principal_id = excluded.principal_id,
          p256dh = excluded.p256dh, auth_sealed = excluded.auth_sealed, created_at = excluded.created_at`,
        pushSubscriptionId,
        principalId,
        create.endpoint,
        create.keys.p256dh,
        authSealed,
        now,
      );
      sql.exec("DELETE FROM push_subscription_events WHERE push_subscription_id = ?", pushSubscriptionId);
      for (const event of new Set(create.events)) {
        sql.exec(
          "INSERT INTO push_subscription_events (push_subscription_id, event) VALUES (?, ?)",
          pushSubscriptionId,
          event,
        );
      }
    });
    return this.pushSubscription(tenantId, pushSubscriptionId);
  }

  protected deletePushSubscription(principalId: string, pushSubscriptionId: string): boolean {
    return (
      this.ctx.storage.sql.exec(
        "DELETE FROM push_subscriptions WHERE principal_id = ? AND push_subscription_id = ?",
        principalId,
        pushSubscriptionId,
      ).rowsWritten > 0
    );
  }

  protected async deliverPushes(tenantId: string): Promise<void> {
    const eventIds = this.pushEventIds.splice(0);
    if (eventIds.length === 0) return;
    const rows = this.ctx.storage.sql
      .exec<PushWakeRow>(
        `SELECT e.event_id, p.push_subscription_id, p.endpoint, p.p256dh, p.auth_sealed,
          e.payload, e.created_at AS event_created_at, s.repository FROM events AS e
          JOIN event_sessions AS es USING (event_id)
          JOIN sessions AS s USING (session_id)
          JOIN push_subscription_events AS pe ON pe.event = json_extract(e.payload, '$.event')
          JOIN push_subscriptions AS p USING (push_subscription_id)
          WHERE e.event_id IN (SELECT value FROM json_each(?))
          ORDER BY e.event_id, p.push_subscription_id`,
        JSON.stringify(eventIds),
      )
      .toArray();
    if (rows.length === 0) return;
    const dataKey = await this.dataKey();
    const privateKey = await vapidPrivateKey(this.env.VAPID_PRIVATE_KEY);
    for (const row of rows) {
      const event = TenantEventSchema.parse({
        ...JSON.parse(row.payload),
        eventId: row.event_id,
        tenantId,
        createdAt: row.event_created_at,
      });
      if (event.event !== "SubscriptionPaused" && event.event !== "SubscriptionEnded") {
        throw new Error(`push wake ${row.event_id} holds unsupported event ${event.event}`);
      }
      const repository = githubRepository(row.repository);
      if (repository === null) throw new Error(`session repository ${row.repository} is not a GitHub repository`);
      const validKey = await importP256dh(row.p256dh).then(
        () => true,
        () => false,
      );
      if (!validKey) {
        this.ctx.storage.sql.exec(
          "DELETE FROM push_subscriptions WHERE push_subscription_id = ? AND p256dh = ?",
          row.push_subscription_id,
          row.p256dh,
        );
        continue;
      }
      const path = `/t/${encodeURIComponent(event.tenantId)}/sessions/${encodeURIComponent(event.sessionId)}`;
      const data =
        event.event === "SubscriptionPaused"
          ? {
              title: `Subscription paused in ${repository.name}`,
              body:
                event.reason.kind === "ByRequest"
                  ? event.reason.message
                  : {
                      DeliveryFailed: "A delivery turn failed. Open the session to decide what to do next.",
                      CreditExhausted:
                        "The provider ran out of credit. Add credit to the provider account or change the persona's secret set, then resume the subscription.",
                      CrewFailing: "Several crew turns failed. Open the session to decide what to do next.",
                      StartsRefused:
                        "Crew sessions repeatedly could not start or take a turn. Open the session to decide what to do next.",
                    }[event.reason.kind],
              path,
            }
          : {
              title: `Subscription ended in ${repository.name}`,
              body: {
                SessionArchived: "The session was archived.",
                SessionFailed: "The session failed.",
                Expired: "The subscription expired.",
                GoalMet: "The subscription reached its goal.",
              }[event.reason],
              path,
            };
      const payload = await buildPushPayload(
        { data: PushNotificationSchema.parse(data), options: { ttl: PUSH_TTL_SECONDS } },
        {
          endpoint: row.endpoint,
          expirationTime: null,
          keys: {
            p256dh: row.p256dh,
            auth: await unseal(
              dataKey,
              row.auth_sealed,
              authContext(row.push_subscription_id),
              "turn notifications off and on again for this browser",
            ),
          },
        },
        {
          privateKey,
          publicKey: this.env.VAPID_PUBLIC_KEY,
          subject: this.env.VAPID_SUBJECT,
        },
      );
      const signal = AbortSignal.timeout(10_000);
      const response = await fetch(row.endpoint, { ...payload, signal }).catch((error: unknown) =>
        signal.aborted ? "The push service did not answer within 10 seconds" : error,
      );
      if (response instanceof Response && (response.status === 404 || response.status === 410)) {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO push_delivery_failures (push_subscription_id, event_id, detail, failed_at) VALUES (?, ?, ?, ?)",
          row.push_subscription_id,
          row.event_id,
          `HTTP ${response.status}`,
          Date.now(),
        );
        continue;
      }
      if (!(response instanceof Response) || !response.ok) {
        console.error(
          `PushDeliveryFailed: push subscription ${row.push_subscription_id} of tenant ${tenantId} did not take event ${row.event_id}: ${response instanceof Response ? `HTTP ${response.status}` : errorOf(response).message}`,
        );
      }
    }
  }

  protected override appendEvent(event: NewTenantEvent, now: number): number {
    const eventId = super.appendEvent(event, now);
    if (event.event === "SubscriptionPaused" || event.event === "SubscriptionEnded") this.pushEventIds.push(eventId);
    return eventId;
  }

  private pushSubscription(tenantId: string, pushSubscriptionId: string): PushSubscription {
    const [row] = this.ctx.storage.sql
      .exec<PushSubscriptionRow>(`${PUSH_SUBSCRIPTION_SELECT} WHERE p.push_subscription_id = ?`, pushSubscriptionId)
      .toArray();
    if (row === undefined) throw new Error(`push subscription ${pushSubscriptionId} vanished while it was read back`);
    return toPushSubscription(tenantId, row);
  }
}
