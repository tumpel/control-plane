import { buildPushPayload } from "@block65/webcrypto-web-push";
import {
  type CreatePushSubscriptionInputSchema,
  PushNotificationSchema,
  PushSubscriptionSchema,
  TenantEventSchema,
} from "@tumpel/schemas";
import { v5 as uuidV5 } from "uuid";
import type { z } from "zod";
import { errorOf, retryableStatus } from "./backoff.ts";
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
  attempts: number;
};

const PUSH_SUBSCRIPTION_SELECT = `SELECT p.push_subscription_id, p.principal_id, p.endpoint, p.created_at,
  (SELECT json_group_array(event) FROM (SELECT event FROM push_subscription_events
    WHERE push_subscription_id = p.push_subscription_id ORDER BY event)) AS events
  FROM push_subscriptions AS p`;
const PUSH_SUBSCRIPTION_NAMESPACE = uuidV5("tumpel:push-subscription", uuidV5.URL);
const PUSH_TTL_SECONDS = 86_400;
const PUSH_RETRIES = 10;
const PUSH_RETRY_BASE_MS = 30_000;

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

const toPushSubscription = (tenantId: string, row: PushSubscriptionRow): PushSubscription =>
  PushSubscriptionSchema.parse({
    pushSubscriptionId: row.push_subscription_id,
    tenantId,
    principalId: row.principal_id,
    endpoint: row.endpoint,
    events: JSON.parse(row.events),
    createdAt: row.created_at,
  });

export abstract class TenantPushSubscriptions extends TenantTriggers {
  private pushDirty = false;
  private pushing: Promise<void> = Promise.resolve();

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
      sql.exec(
        `DELETE FROM push_deliveries WHERE push_subscription_id = ? AND EXISTS
          (SELECT 1 FROM push_subscriptions WHERE push_subscription_id = ? AND principal_id != ?)`,
        pushSubscriptionId,
        pushSubscriptionId,
        principalId,
      );
      sql.exec("DELETE FROM push_delivery_failures WHERE push_subscription_id = ?", pushSubscriptionId);
      sql.exec("DELETE FROM push_subscription_events WHERE push_subscription_id = ?", pushSubscriptionId);
      for (const event of new Set([...create.events, "SubscriptionPaused", "SubscriptionEnded"])) {
        sql.exec(
          "INSERT INTO push_subscription_events (push_subscription_id, event) VALUES (?, ?)",
          pushSubscriptionId,
          event,
        );
      }
      const rearmed = sql.exec(
        "UPDATE push_deliveries SET attempts = 0, due_at = ? WHERE push_subscription_id = ?",
        now,
        pushSubscriptionId,
      ).rowsWritten;
      if (rearmed > 0) this.pushDirty = true;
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

  protected deliverPushes(tenantId: string, now = Date.now()): Promise<void> {
    const deliver = async (): Promise<void> => {
      await this.sendPushes(tenantId, now);
      await this.armAlarm();
    };
    this.pushing = this.pushing.then(deliver, deliver);
    return this.pushing;
  }

  protected takePushDirty(): boolean {
    const dirty = this.pushDirty;
    this.pushDirty = false;
    return dirty;
  }

  private async sendPushes(tenantId: string, now: number): Promise<void> {
    const rows = this.ctx.storage.sql
      .exec<PushWakeRow>(
        `SELECT w.event_id, w.attempts, p.push_subscription_id, p.endpoint, p.p256dh, p.auth_sealed,
          e.payload, e.created_at AS event_created_at, s.repository FROM push_deliveries AS w
          JOIN push_subscriptions AS p USING (push_subscription_id)
          JOIN events AS e USING (event_id)
          JOIN event_sessions AS es USING (event_id)
          JOIN sessions AS s ON s.session_id = es.session_id AND s.principal_id = p.principal_id
          WHERE w.due_at <= ? ORDER BY w.event_id, p.push_subscription_id`,
        now,
      )
      .toArray();
    if (rows.length === 0) return;
    const keys = await Promise.all([this.dataKey(), vapidPrivateKey(this.env.VAPID_PRIVATE_KEY)]).then(
      ([dataKey, privateKey]) => ({ dataKey, privateKey }),
      errorOf,
    );
    for (const row of rows) {
      if (keys instanceof Error) {
        this.failPush(row, keys.message, now);
        continue;
      }
      await this.deliverPush(tenantId, row, now, keys).catch((error: unknown) =>
        this.failPush(row, errorOf(error).message, now),
      );
    }
  }

  private async deliverPush(
    tenantId: string,
    row: PushWakeRow,
    now: number,
    { dataKey, privateKey }: { dataKey: CryptoKey; privateKey: string },
  ): Promise<void> {
    const event = TenantEventSchema.parse({
      ...JSON.parse(row.payload),
      eventId: row.event_id,
      tenantId,
      createdAt: row.event_created_at,
    });
    if (event.event !== "SubscriptionPaused" && event.event !== "SubscriptionEnded") {
      throw new Error(`push delivery ${row.event_id} holds unsupported event ${event.event}`);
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
      return;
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
        "DELETE FROM push_subscriptions WHERE push_subscription_id = ? AND p256dh = ? AND auth_sealed = ?",
        row.push_subscription_id,
        row.p256dh,
        row.auth_sealed,
      );
      return;
    }
    if (response instanceof Response && response.ok) {
      this.completePush(row);
      return;
    }
    const detail = response instanceof Response ? `HTTP ${response.status}` : errorOf(response).message;
    const retryable = !(response instanceof Response) || retryableStatus(response.status);
    if (retryable && row.attempts < PUSH_RETRIES) {
      this.retryPush(tenantId, row, detail, now);
      return;
    }
    this.failPush(
      row,
      retryable
        ? `the push service still failed after ${PUSH_RETRIES} retries: ${detail}`
        : `the push service answered ${detail}, which no retry changes`,
      now,
    );
  }

  private retryPush(tenantId: string, row: PushWakeRow, detail: string, now: number): void {
    const attempts = row.attempts + 1;
    const updated = this.ctx.storage.sql.exec(
      `UPDATE push_deliveries SET attempts = ?, due_at = ?
        WHERE event_id = ? AND push_subscription_id = ? AND attempts = ? AND EXISTS
          (SELECT 1 FROM push_subscriptions WHERE push_subscription_id = ? AND p256dh = ? AND auth_sealed = ?)`,
      attempts,
      now + PUSH_RETRY_BASE_MS * 2 ** row.attempts,
      row.event_id,
      row.push_subscription_id,
      row.attempts,
      row.push_subscription_id,
      row.p256dh,
      row.auth_sealed,
    ).rowsWritten;
    if (updated > 0) {
      console.error(
        `PushDeliveryFailed: push subscription ${row.push_subscription_id} of tenant ${tenantId} did not take event ${row.event_id}: ${detail}; retry ${attempts} of ${PUSH_RETRIES} is stored`,
      );
    }
  }

  private failPush(row: PushWakeRow, detail: string, now: number): void {
    const failed = this.ctx.storage.transactionSync(() => {
      const deleted = this.ctx.storage.sql.exec(
        `DELETE FROM push_deliveries WHERE event_id = ? AND push_subscription_id = ? AND attempts = ? AND EXISTS
          (SELECT 1 FROM push_subscriptions WHERE push_subscription_id = ? AND p256dh = ? AND auth_sealed = ?)`,
        row.event_id,
        row.push_subscription_id,
        row.attempts,
        row.push_subscription_id,
        row.p256dh,
        row.auth_sealed,
      ).rowsWritten;
      if (deleted === 0) return false;
      this.ctx.storage.sql.exec(
        `INSERT INTO push_delivery_failures (push_subscription_id, event_id, detail, failed_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (push_subscription_id) DO UPDATE SET
            event_id = excluded.event_id, detail = excluded.detail, failed_at = excluded.failed_at`,
        row.push_subscription_id,
        row.event_id,
        detail,
        now,
      );
      return true;
    });
    if (failed) {
      console.error(
        `PushDeliveryFailed: push subscription ${row.push_subscription_id} dropped event ${row.event_id}: ${detail}`,
      );
    }
  }

  private completePush(row: PushWakeRow): void {
    this.ctx.storage.transactionSync(() => {
      const deleted = this.ctx.storage.sql.exec(
        `DELETE FROM push_deliveries WHERE event_id = ? AND push_subscription_id = ? AND attempts = ? AND EXISTS
          (SELECT 1 FROM push_subscriptions WHERE push_subscription_id = ? AND p256dh = ? AND auth_sealed = ?)`,
        row.event_id,
        row.push_subscription_id,
        row.attempts,
        row.push_subscription_id,
        row.p256dh,
        row.auth_sealed,
      ).rowsWritten;
      if (deleted === 0) return;
      this.ctx.storage.sql.exec(
        "DELETE FROM push_delivery_failures WHERE push_subscription_id = ?",
        row.push_subscription_id,
      );
    });
  }

  protected override appendEvent(event: NewTenantEvent, now: number): number {
    const eventId = super.appendEvent(event, now);
    if (event.event !== "SubscriptionPaused" && event.event !== "SubscriptionEnded") return eventId;
    const deliveries = this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO push_deliveries (event_id, push_subscription_id, attempts, due_at)
        SELECT ?, p.push_subscription_id, 0, ? FROM push_subscriptions AS p
        JOIN push_subscription_events AS pe ON pe.push_subscription_id = p.push_subscription_id
        JOIN sessions AS s ON s.principal_id = p.principal_id
        WHERE pe.event = ? AND s.session_id = ?`,
      eventId,
      now,
      event.event,
      event.sessionId,
    ).rowsWritten;
    if (deliveries > 0) this.pushDirty = true;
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
