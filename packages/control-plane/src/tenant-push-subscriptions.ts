import { buildPushPayload } from "@block65/webcrypto-web-push";
import {
  type CreatePushSubscriptionInputSchema,
  PushNotificationSchema,
  PushSubscriptionSchema,
  TenantEventSchema,
} from "@tumpel/schemas";
import { and, desc, eq, exists, inArray, isNull, lte, ne, notExists, sql as sqlExpression } from "drizzle-orm";
import { v5 as uuidV5 } from "uuid";
import type { z } from "zod";
import { errorOf } from "./backoff.ts";
import { boundedTo } from "./bounded-detail.ts";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { inJsonList } from "./db/values.ts";
import { fromBase64, seal, unseal } from "./envelope.ts";
import { githubRepository } from "./github.ts";
import { withTimeout } from "./http.ts";
import { reportingRows } from "./operation-rows.ts";
import { CREATED_ORDER, keyset, orderedBy, PAGE_LIMIT, pageOf, searched } from "./paging.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import type { NewTenantEvent } from "./tenant-events.ts";
import { TenantTriggers } from "./tenant-triggers.ts";
import { type CallEnd, NOTHING_TO_DO, type NothingToDo, type OutsideCall, type SendPush, taken } from "./work.ts";

export type PushSubscription = z.infer<typeof PushSubscriptionSchema>;
type PushSubscriptionCreate = z.infer<typeof CreatePushSubscriptionInputSchema>["subscription"];

type PushWakeRow = {
  eventId: number;
  pushSubscriptionId: string;
  principalId: string;
  endpoint: string;
  p256dh: string;
  authSealed: string;
  payload: string;
  eventCreatedAt: number;
  repository: string;
  retiredAt: number | null;
};

type PushOutcome = { kind: "Delivered" } | { kind: "Failed"; detail: string; retire: boolean } | { kind: "Abandoned" };

type PreparedPush = { kind: "Ready"; payload: Awaited<ReturnType<typeof buildPushPayload>> };

const pushHeaders = (payload: PreparedPush["payload"]): Headers => {
  const headers = new Headers(payload.headers);
  headers.delete("content-length");
  return headers;
};

const PUSHED_EVENTS = [
  "SubscriptionPaused",
  "SubscriptionEnded",
  "SessionFailed",
  "SessionAtRest",
  "QuestionAsked",
] as const;
type PushedEvent = { event: (typeof PUSHED_EVENTS)[number] };

const isPushed = <E extends { event: string }>(event: E): event is Extract<E, PushedEvent> =>
  PUSHED_EVENTS.some((pushed) => pushed === event.event);

const PUSH_SUBSCRIPTION_NAMESPACE = uuidV5("tumpel:push-subscription", uuidV5.URL);
const PUSH_TTL_SECONDS = 86_400;
const PUSH_ALARM_BATCH = 16;
const PUSH_SEND_TIMEOUT_MS = 10_000;
const SQL_PARAMETER_LIMIT = 100;
const FAN_OUT_ROWS_PER_INSERT = SQL_PARAMETER_LIMIT / 4;
const PUSH_RETIRED_DETAIL =
  "the push service retired this registration after HTTP 404 or 410; this notification was not sent";
const {
  pushDeliveries,
  pushDeliveryFailures,
  pushEventDeliveries,
  pushEvents,
  pushSubscriptionEvents,
  pushSubscriptionRetirements,
  pushSubscriptions,
} = tenantSchema;
type TenantDb = DurableDb<typeof tenantSchema>;
const retiredAt = sqlExpression<
  number | null
>`coalesce(${pushSubscriptionRetirements.retiredAt}, ${pushSubscriptions.disabledAt})`;

const pushFailure = (end: CallEnd): { detail: string; retire: boolean } => {
  const answer = end.kind === "Answered" ? `HTTP ${end.status}` : end.detail;
  if (end.kind === "Answered" && (end.status === 404 || end.status === 410)) {
    return {
      detail: `the push service answered ${answer}; this registration can no longer receive pushes`,
      retire: true,
    };
  }
  return { detail: `the push service did not take the notification: ${answer}`, retire: false };
};

const authContext = (pushSubscriptionId: string): string => `push-subscription/${pushSubscriptionId}/auth`;

const registrationMatches = (row: PushWakeRow) =>
  and(
    eq(pushSubscriptions.pushSubscriptionId, row.pushSubscriptionId),
    eq(pushSubscriptions.principalId, row.principalId),
    eq(pushSubscriptions.p256dh, row.p256dh),
    eq(pushSubscriptions.authSealed, row.authSealed),
  );

const deliveryMatches = (row: PushWakeRow) =>
  and(eq(pushEventDeliveries.eventId, row.eventId), eq(pushEventDeliveries.pushSubscriptionId, row.pushSubscriptionId));

type FailedPush = { pushSubscriptionId: string; eventId: number };

const insertFailure = (
  db: TenantDb,
  { pushSubscriptionId, eventId }: FailedPush,
  detail: string,
  failedAt: number,
  retired: boolean,
  retire: boolean,
): void => {
  if (!retired) {
    db.insert(pushDeliveryFailures)
      .values({ pushSubscriptionId, eventId, detail, failedAt })
      .onConflictDoUpdate({
        target: [pushDeliveryFailures.pushSubscriptionId, pushDeliveryFailures.eventId],
        set: { detail, failedAt },
      })
      .run();
  }
  if (retire) {
    db.insert(pushSubscriptionRetirements)
      .values({ pushSubscriptionId, retiredAt: failedAt })
      .onConflictDoNothing()
      .run();
  }
};

const logFailure = ({ pushSubscriptionId, eventId }: FailedPush, detail: string): void =>
  console.error(`PushDeliveryFailed: push subscription ${pushSubscriptionId} dropped event ${eventId}: ${detail}`);

const dropSettledEvent = (db: TenantDb, eventId: number): void => {
  db.delete(pushEvents)
    .where(
      and(
        eq(pushEvents.eventId, eventId),
        notExists(
          db
            .select({ eventId: pushEventDeliveries.eventId })
            .from(pushEventDeliveries)
            .where(eq(pushEventDeliveries.eventId, eventId)),
        ),
      ),
    )
    .run();
};

const dropDeviceDeliveries = (db: TenantDb, pushSubscriptionId: string): void => {
  db.delete(pushEvents)
    .where(
      and(
        inArray(
          pushEvents.eventId,
          db
            .select({ eventId: pushEventDeliveries.eventId })
            .from(pushEventDeliveries)
            .where(eq(pushEventDeliveries.pushSubscriptionId, pushSubscriptionId)),
        ),
        notExists(
          db
            .select({ eventId: pushEventDeliveries.eventId })
            .from(pushEventDeliveries)
            .where(
              and(
                eq(pushEventDeliveries.eventId, pushEvents.eventId),
                ne(pushEventDeliveries.pushSubscriptionId, pushSubscriptionId),
              ),
            ),
        ),
      ),
    )
    .run();
  db.delete(pushEventDeliveries).where(eq(pushEventDeliveries.pushSubscriptionId, pushSubscriptionId)).run();
  db.delete(pushDeliveries).where(eq(pushDeliveries.pushSubscriptionId, pushSubscriptionId)).run();
};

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

const selectPushSubscriptions = (db: TenantDb) =>
  db
    .select({
      pushSubscriptionId: pushSubscriptions.pushSubscriptionId,
      principalId: pushSubscriptions.principalId,
      endpoint: pushSubscriptions.endpoint,
      createdAt: pushSubscriptions.createdAt,
    })
    .from(pushSubscriptions);

type PushSubscriptionRow = ReturnType<ReturnType<typeof selectPushSubscriptions>["all"]>[number];

const toPushSubscriptions = (db: TenantDb, tenantId: string, rows: PushSubscriptionRow[]): PushSubscription[] => {
  if (rows.length === 0) return [];
  const ids = rows.map(({ pushSubscriptionId }) => pushSubscriptionId);
  const eventRows = db
    .select({ pushSubscriptionId: pushSubscriptionEvents.pushSubscriptionId, event: pushSubscriptionEvents.event })
    .from(pushSubscriptionEvents)
    .where(inJsonList(pushSubscriptionEvents.pushSubscriptionId, ids))
    .orderBy(pushSubscriptionEvents.pushSubscriptionId, pushSubscriptionEvents.event)
    .all();
  const failureRows = db
    .select({
      pushSubscriptionId: pushDeliveryFailures.pushSubscriptionId,
      eventId: pushDeliveryFailures.eventId,
      detail: pushDeliveryFailures.detail,
      failedAt: pushDeliveryFailures.failedAt,
    })
    .from(pushDeliveryFailures)
    .where(inJsonList(pushDeliveryFailures.pushSubscriptionId, ids))
    .orderBy(
      pushDeliveryFailures.pushSubscriptionId,
      desc(pushDeliveryFailures.failedAt),
      desc(pushDeliveryFailures.eventId),
    )
    .all();
  const events = new Map<string, string[]>();
  for (const { pushSubscriptionId, event } of eventRows) {
    events.set(pushSubscriptionId, [...(events.get(pushSubscriptionId) ?? []), event]);
  }
  const failures = new Map<string, (typeof failureRows)[number]>();
  for (const failure of failureRows) {
    if (!failures.has(failure.pushSubscriptionId)) failures.set(failure.pushSubscriptionId, failure);
  }
  return rows.map((row) => {
    const failure = failures.get(row.pushSubscriptionId);
    return PushSubscriptionSchema.parse({
      ...row,
      tenantId,
      events: events.get(row.pushSubscriptionId) ?? [],
      status:
        failure === undefined
          ? { delivery: "Delivering" }
          : {
              delivery: "Failed",
              eventId: failure.eventId,
              detail: failure.detail,
              failedAt: new Date(failure.failedAt).toISOString(),
            },
    });
  });
};

export abstract class TenantPushSubscriptions extends TenantTriggers {
  private pushDirty = false;
  private pushing: Promise<void> | null = null;

  protected listPushSubscriptions({
    tenantId,
    principalId,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
    event,
  }: TenantInput<"listPushSubscriptions">): TenantResult<"listPushSubscriptions"> {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const field = orderedBy(order, CREATED_ORDER);
    const page = keyset(order, pushSubscriptions[field], pushSubscriptions.pushSubscriptionId, after);
    const listens =
      event === undefined
        ? undefined
        : exists(
            db
              .select({ event: pushSubscriptionEvents.event })
              .from(pushSubscriptionEvents)
              .where(
                and(
                  eq(pushSubscriptionEvents.pushSubscriptionId, pushSubscriptions.pushSubscriptionId),
                  eq(pushSubscriptionEvents.event, event),
                ),
              ),
          );
    const rows = selectPushSubscriptions(db)
      .where(
        and(
          eq(pushSubscriptions.principalId, principalId),
          searched(search, pushSubscriptions.endpoint),
          listens,
          page.where,
        ),
      )
      .orderBy(...page.orderBy)
      .limit(limit + 1)
      .all();
    const { items, nextCursor } = pageOf(
      toPushSubscriptions(db, tenantId, rows),
      limit,
      order,
      (subscription) => ({ id: subscription.pushSubscriptionId, key: subscription[field] }),
      (subscription) => subscription,
    );
    return { subscriptions: items, nextCursor };
  }

  protected async createPushSubscription(
    tenantId: string,
    principalId: string,
    create: PushSubscriptionCreate,
    now: number,
  ): Promise<PushSubscription> {
    await importP256dh(create.keys.p256dh);
    const db = durableDb(this.ctx.storage, tenantSchema);
    const pushSubscriptionId = uuidV5(create.endpoint, PUSH_SUBSCRIPTION_NAMESPACE);
    const dataKey = await this.dataKey();
    const existing = db
      .select({
        principalId: tenantSchema.pushSubscriptions.principalId,
        p256dh: tenantSchema.pushSubscriptions.p256dh,
        authSealed: tenantSchema.pushSubscriptions.authSealed,
      })
      .from(tenantSchema.pushSubscriptions)
      .where(eq(tenantSchema.pushSubscriptions.pushSubscriptionId, pushSubscriptionId))
      .get();
    const unchanged =
      existing !== undefined &&
      existing.principalId === principalId &&
      existing.p256dh === create.keys.p256dh &&
      (await unseal(dataKey, existing.authSealed, authContext(pushSubscriptionId))) === create.keys.auth;
    const authSealed = unchanged
      ? existing.authSealed
      : await seal(dataKey, create.keys.auth, authContext(pushSubscriptionId));
    this.records.transaction(() => {
      const previous = db
        .select({ principalId: tenantSchema.pushSubscriptions.principalId })
        .from(tenantSchema.pushSubscriptions)
        .where(eq(tenantSchema.pushSubscriptions.pushSubscriptionId, pushSubscriptionId))
        .get();
      const registration = { principalId, p256dh: create.keys.p256dh, authSealed, createdAt: now };
      db.insert(pushSubscriptions)
        .values({ pushSubscriptionId, endpoint: create.endpoint, ...registration })
        .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { ...registration, disabledAt: null } })
        .run();
      db.delete(pushSubscriptionRetirements)
        .where(eq(pushSubscriptionRetirements.pushSubscriptionId, pushSubscriptionId))
        .run();
      db.delete(pushDeliveryFailures).where(eq(pushDeliveryFailures.pushSubscriptionId, pushSubscriptionId)).run();
      if (previous !== undefined && previous.principalId !== principalId) {
        dropDeviceDeliveries(db, pushSubscriptionId);
        this.pushDirty = true;
      }
      db.delete(pushSubscriptionEvents).where(eq(pushSubscriptionEvents.pushSubscriptionId, pushSubscriptionId)).run();
      for (const event of new Set([...create.events, "SubscriptionPaused", "SubscriptionEnded"])) {
        db.insert(pushSubscriptionEvents).values({ pushSubscriptionId, event }).run();
      }
    });
    return this.pushSubscription(tenantId, pushSubscriptionId);
  }

  protected deletePushSubscription(principalId: string, pushSubscriptionId: string): boolean {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const deleted = this.records.transaction(() => {
      const owned = db
        .select({ pushSubscriptionId: pushSubscriptions.pushSubscriptionId })
        .from(pushSubscriptions)
        .where(
          and(
            eq(pushSubscriptions.principalId, principalId),
            eq(pushSubscriptions.pushSubscriptionId, pushSubscriptionId),
          ),
        )
        .get();
      if (owned === undefined) return false;
      dropDeviceDeliveries(db, pushSubscriptionId);
      db.delete(pushSubscriptions).where(eq(pushSubscriptions.pushSubscriptionId, pushSubscriptionId)).run();
      return true;
    });
    if (deleted) this.pushDirty = true;
    return deleted;
  }

  protected override async armAlarm(sendingTurnId?: string, pushRecoveryAt?: number): Promise<void> {
    await super.armAlarm(sendingTurnId, this.pushing === null ? pushRecoveryAt : Date.now() + PUSH_SEND_TIMEOUT_MS);
  }

  protected deliverPushes(tenantId: string): Promise<void> {
    if (this.pushing !== null) return this.pushing;
    const deliver = async (): Promise<void> => {
      try {
        if (!(await this.sendPushes(tenantId, Date.now()))) return;
      } finally {
        this.pushing = null;
      }
      await this.armAlarm();
    };
    this.pushing = reportingRows(this.env, tenantId, { operation: "deliverPushes" }, deliver);
    return this.pushing;
  }

  protected takePushDirty(): boolean {
    const dirty = this.pushDirty;
    this.pushDirty = false;
    return dirty;
  }

  private adoptLegacyPushes(now: number): void {
    const db = durableDb(this.ctx.storage, tenantSchema);
    this.records.transaction(() => {
      const due = db
        .select({ eventId: pushDeliveries.eventId, pushSubscriptionId: pushDeliveries.pushSubscriptionId })
        .from(pushDeliveries)
        .where(lte(pushDeliveries.dueAt, now))
        .orderBy(pushDeliveries.dueAt)
        .limit(PUSH_ALARM_BATCH)
        .all();
      for (const { eventId, pushSubscriptionId } of due) {
        const legacy = and(
          eq(pushDeliveries.eventId, eventId),
          eq(pushDeliveries.pushSubscriptionId, pushSubscriptionId),
        );
        db.insert(pushEvents)
          .select(
            db
              .select({
                eventId: pushDeliveries.eventId,
                principalId: pushDeliveries.principalId,
                repository: pushDeliveries.repository,
                payload: pushDeliveries.payload,
                eventCreatedAt: pushDeliveries.eventCreatedAt,
              })
              .from(pushDeliveries)
              .where(legacy),
          )
          .onConflictDoNothing()
          .run();
        db.insert(pushEventDeliveries)
          .select(
            db
              .select({
                eventId: pushDeliveries.eventId,
                pushSubscriptionId: pushDeliveries.pushSubscriptionId,
                attempts: pushDeliveries.attempts,
                dueAt: pushDeliveries.dueAt,
              })
              .from(pushDeliveries)
              .where(legacy),
          )
          .onConflictDoNothing()
          .run();
        db.delete(pushDeliveries).where(legacy).run();
      }
    });
  }

  private async sendPushes(tenantId: string, now: number): Promise<boolean> {
    this.adoptLegacyPushes(now);
    const db = durableDb(this.ctx.storage, tenantSchema);
    const rows = db
      .select({
        eventId: pushEventDeliveries.eventId,
        pushSubscriptionId: pushEventDeliveries.pushSubscriptionId,
        principalId: pushEvents.principalId,
        endpoint: pushSubscriptions.endpoint,
        p256dh: pushSubscriptions.p256dh,
        authSealed: pushSubscriptions.authSealed,
        payload: pushEvents.payload,
        eventCreatedAt: pushEvents.eventCreatedAt,
        repository: pushEvents.repository,
        retiredAt,
      })
      .from(pushEventDeliveries)
      .innerJoin(pushEvents, eq(pushEvents.eventId, pushEventDeliveries.eventId))
      .innerJoin(pushSubscriptions, eq(pushSubscriptions.pushSubscriptionId, pushEventDeliveries.pushSubscriptionId))
      .leftJoin(
        pushSubscriptionRetirements,
        eq(pushSubscriptionRetirements.pushSubscriptionId, pushEventDeliveries.pushSubscriptionId),
      )
      .where(lte(pushEventDeliveries.dueAt, now))
      .orderBy(pushEventDeliveries.eventId, pushEventDeliveries.pushSubscriptionId)
      .limit(PUSH_ALARM_BATCH)
      .all();
    if (rows.length === 0) return false;
    this.records.transaction(() => {
      for (const row of rows) {
        db.update(pushEventDeliveries)
          .set({ dueAt: now + PUSH_SEND_TIMEOUT_MS })
          .where(deliveryMatches(row))
          .run();
      }
    });
    await this.armAlarm(undefined, now + PUSH_SEND_TIMEOUT_MS);
    const keys = await Promise.all([this.dataKey(), vapidPrivateKey(this.env.VAPID_PRIVATE_KEY)]).then(
      ([dataKey, privateKey]) => ({ dataKey, privateKey }),
      errorOf,
    );
    for (const row of rows) {
      if (keys instanceof Error) {
        this.failPush(row, row.retiredAt === null ? keys.message : PUSH_RETIRED_DETAIL, Date.now());
        continue;
      }
      await this.deliverPush(tenantId, row, keys);
    }
    return true;
  }

  private async deliverPush(
    tenantId: string,
    row: PushWakeRow,
    keys: { dataKey: CryptoKey; privateKey: string },
  ): Promise<void> {
    let prepared: PreparedPush | PushOutcome;
    try {
      prepared = await this.preparePush(tenantId, row, keys);
    } catch (error: unknown) {
      this.failPush(row, errorOf(error).message, Date.now());
      return;
    }
    let outcome: PushOutcome;
    if (prepared.kind === "Ready") {
      const current = durableDb(this.ctx.storage, tenantSchema)
        .select({
          pushSubscriptionId: pushSubscriptions.pushSubscriptionId,
          retiredAt,
        })
        .from(pushSubscriptions)
        .innerJoin(pushEventDeliveries, deliveryMatches(row))
        .leftJoin(
          pushSubscriptionRetirements,
          eq(pushSubscriptionRetirements.pushSubscriptionId, pushSubscriptions.pushSubscriptionId),
        )
        .where(registrationMatches(row))
        .get();
      outcome = await this.sendPush(row, prepared.payload, current);
    } else {
      outcome = prepared;
    }
    if (outcome.kind === "Delivered") this.completePush(row);
    else if (outcome.kind === "Failed") this.failPush(row, outcome.detail, Date.now(), outcome.retire);
    else this.redeliver(row);
  }

  private redeliver(row: PushWakeRow): void {
    durableDb(this.ctx.storage, tenantSchema)
      .update(pushEventDeliveries)
      .set({ dueAt: Date.now() })
      .where(deliveryMatches(row))
      .run();
  }

  private async preparePush(
    tenantId: string,
    row: PushWakeRow,
    { dataKey, privateKey }: { dataKey: CryptoKey; privateKey: string },
  ): Promise<PreparedPush | PushOutcome> {
    if (row.retiredAt !== null) return { kind: "Failed", detail: PUSH_RETIRED_DETAIL, retire: false };
    const event = TenantEventSchema.parse({
      ...JSON.parse(row.payload),
      eventId: row.eventId,
      tenantId,
      createdAt: row.eventCreatedAt,
    });
    if (!isPushed(event)) {
      throw new Error(`push delivery ${row.eventId} holds unsupported event ${event.event}`);
    }
    const repository = githubRepository(row.repository);
    if (repository === null) throw new Error(`session repository ${row.repository} is not a GitHub repository`);
    const validKey = await importP256dh(row.p256dh).then(
      () => true,
      () => false,
    );
    if (!validKey) {
      return {
        kind: "Failed",
        detail: "the browser returned an invalid P-256 key; register this device again",
        retire: false,
      };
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
        : event.event === "SessionFailed"
          ? {
              title: `Session failed in ${repository.name}`,
              body: "The session takes no more turns. Open it to read what failed.",
              path,
            }
          : event.event === "SessionAtRest"
            ? {
                title: `Session stopped in ${repository.name}`,
                body: "The session finished its turn and nothing starts it again. Open it to read the result.",
                path,
              }
            : event.event === "QuestionAsked"
              ? { title: `Question in ${repository.name}`, body: event.question, path }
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
            row.authSealed,
            authContext(row.pushSubscriptionId),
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
    return { kind: "Ready", payload };
  }

  private async sendPush(
    row: PushWakeRow,
    payload: PreparedPush["payload"],
    current: { pushSubscriptionId: string; retiredAt: number | null } | undefined,
  ): Promise<PushOutcome> {
    if (current === undefined) return { kind: "Abandoned" };
    if (current.retiredAt !== null) return { kind: "Failed", detail: PUSH_RETIRED_DETAIL, retire: false };
    const headers = pushHeaders(payload);
    const response = await withTimeout(PUSH_SEND_TIMEOUT_MS, (signal) =>
      fetch(row.endpoint, { ...payload, headers, signal }).catch((error: unknown) =>
        signal.aborted ? "no answer within 10 seconds" : error,
      ),
    );
    if (response instanceof Response) await response.body?.cancel();
    const end: CallEnd =
      response instanceof Response
        ? { kind: "Answered", status: response.status }
        : { kind: "Unanswered", detail: errorOf(response).message };
    return taken(end) ? { kind: "Delivered" } : { kind: "Failed", ...pushFailure(end) };
  }

  private failPush(row: PushWakeRow, detail: string, failedAt: number, retire = false): void {
    const bounded = boundedTo(PushNotificationSchema.shape.body.maxLength, detail);
    const db = durableDb(this.ctx.storage, tenantSchema);
    const failed = this.records.transaction(() => {
      const current = db
        .select({
          pushSubscriptionId: pushSubscriptions.pushSubscriptionId,
          retiredAt,
        })
        .from(pushSubscriptions)
        .leftJoin(
          pushSubscriptionRetirements,
          eq(pushSubscriptionRetirements.pushSubscriptionId, pushSubscriptions.pushSubscriptionId),
        )
        .where(registrationMatches(row))
        .get();
      if (current === undefined) {
        db.update(pushEventDeliveries).set({ dueAt: Date.now() }).where(deliveryMatches(row)).run();
        return false;
      }
      const deleted = db
        .delete(pushEventDeliveries)
        .where(deliveryMatches(row))
        .returning({ eventId: pushEventDeliveries.eventId })
        .all();
      if (deleted.length === 0) return false;
      dropSettledEvent(db, row.eventId);
      insertFailure(db, row, bounded, failedAt, current.retiredAt !== null, retire);
      return true;
    });
    if (failed) logFailure(row, bounded);
  }

  private completePush(row: PushWakeRow): void {
    this.records.transaction(() => {
      const db = durableDb(this.ctx.storage, tenantSchema);
      const current = db
        .select({ pushSubscriptionId: pushSubscriptions.pushSubscriptionId })
        .from(pushSubscriptions)
        .where(registrationMatches(row))
        .get();
      if (current !== undefined) {
        db.delete(pushEventDeliveries).where(deliveryMatches(row)).run();
        dropSettledEvent(db, row.eventId);
      } else db.update(pushEventDeliveries).set({ dueAt: Date.now() }).where(deliveryMatches(row)).run();
    });
  }

  protected override appendEvent(event: NewTenantEvent, now: number): number {
    const eventId = super.appendEvent(event, now);
    if (!isPushed(event) || this.usesQueue(event.sessionId)) return eventId;
    const db = durableDb(this.ctx.storage, tenantSchema);
    const session = this.sessionOrStart(event.sessionId);
    if (session === null) return eventId;
    const targets = this.pushTargets(event.event, session.principal_id);
    if (targets.length === 0) return eventId;
    db.insert(pushEvents)
      .values({
        eventId,
        principalId: session.principal_id,
        repository: session.repository,
        payload: JSON.stringify(event),
        eventCreatedAt: now,
      })
      .run();
    for (let start = 0; start < targets.length; start += FAN_OUT_ROWS_PER_INSERT) {
      db.insert(pushEventDeliveries)
        .values(
          targets
            .slice(start, start + FAN_OUT_ROWS_PER_INSERT)
            .map(({ pushSubscriptionId }) => ({ eventId, pushSubscriptionId, attempts: 0, dueAt: now })),
        )
        .run();
    }
    this.pushDirty = true;
    return eventId;
  }

  private pushTargets(event: string, principalId: string): { pushSubscriptionId: string }[] {
    return durableDb(this.ctx.storage, tenantSchema)
      .select({ pushSubscriptionId: pushSubscriptions.pushSubscriptionId })
      .from(pushSubscriptions)
      .innerJoin(
        pushSubscriptionEvents,
        eq(pushSubscriptionEvents.pushSubscriptionId, pushSubscriptions.pushSubscriptionId),
      )
      .leftJoin(
        pushSubscriptionRetirements,
        eq(pushSubscriptionRetirements.pushSubscriptionId, pushSubscriptions.pushSubscriptionId),
      )
      .where(
        and(eq(pushSubscriptions.principalId, principalId), eq(pushSubscriptionEvents.event, event), isNull(retiredAt)),
      )
      .all();
  }

  protected override callListeners(eventId: number, event: string, sessionId: string): void {
    super.callListeners(eventId, event, sessionId);
    const session = this.sessionOrStart(sessionId);
    if (session === null || !isPushed({ event })) return;
    for (const { pushSubscriptionId } of this.pushTargets(event, session.principal_id))
      this.work.add(`${pushSubscriptionId}/${eventId}`, { type: "SendPush", pushSubscriptionId, eventId });
  }

  private pushRow({ pushSubscriptionId, eventId }: SendPush): PushWakeRow | null {
    const [event] = this.records.eventPage(eventId - 1, {}, 1);
    if (event?.eventId !== eventId || event.sessionId === undefined) return null;
    const session = this.sessionOrStart(event.sessionId);
    if (session === null) return null;
    const device = durableDb(this.ctx.storage, tenantSchema)
      .select({
        endpoint: pushSubscriptions.endpoint,
        p256dh: pushSubscriptions.p256dh,
        authSealed: pushSubscriptions.authSealed,
        retiredAt,
      })
      .from(pushSubscriptions)
      .leftJoin(
        pushSubscriptionRetirements,
        eq(pushSubscriptionRetirements.pushSubscriptionId, pushSubscriptions.pushSubscriptionId),
      )
      .where(
        and(
          eq(pushSubscriptions.pushSubscriptionId, pushSubscriptionId),
          eq(pushSubscriptions.principalId, session.principal_id),
          isNull(retiredAt),
        ),
      )
      .get();
    if (device === undefined) return null;
    return {
      ...device,
      eventId,
      pushSubscriptionId,
      principalId: session.principal_id,
      payload: JSON.stringify(event.payload),
      eventCreatedAt: event.createdAt,
      repository: session.repository,
    };
  }

  protected async pushCall(tenantId: string, work: SendPush): Promise<OutsideCall | NothingToDo> {
    const row = this.pushRow(work);
    if (row === null) return NOTHING_TO_DO;
    const prepared = await Promise.all([this.dataKey(), vapidPrivateKey(this.env.VAPID_PRIVATE_KEY)])
      .then(([dataKey, privateKey]) => this.preparePush(tenantId, row, { dataKey, privateKey }))
      .catch((error: unknown) => ({ kind: "Failed" as const, detail: errorOf(error).message }));
    if (prepared.kind === "Ready") {
      const { payload } = prepared;
      const headers = Object.fromEntries(pushHeaders(payload));
      return { kind: "OutsideCall", url: row.endpoint, headers, body: new Uint8Array(payload.body) };
    }
    if (prepared.kind === "Failed") this.recordPushFailure(work, prepared.detail, false);
    return NOTHING_TO_DO;
  }

  protected pushCallEnded(work: SendPush, end: CallEnd, lastTry: boolean): void {
    if (taken(end) || this.pushRow(work) === null) return;
    const { detail, retire } = pushFailure(end);
    if (retire || lastTry) this.recordPushFailure(work, detail, retire);
  }

  private recordPushFailure(push: SendPush, detail: string, retire: boolean): void {
    const bounded = boundedTo(PushNotificationSchema.shape.body.maxLength, detail);
    this.records.transaction(() =>
      insertFailure(durableDb(this.ctx.storage, tenantSchema), push, bounded, Date.now(), false, retire),
    );
    logFailure(push, bounded);
  }

  private pushSubscription(tenantId: string, pushSubscriptionId: string): PushSubscription {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const [subscription] = toPushSubscriptions(
      db,
      tenantId,
      selectPushSubscriptions(db).where(eq(pushSubscriptions.pushSubscriptionId, pushSubscriptionId)).all(),
    );
    if (subscription === undefined) {
      throw new Error(`push subscription ${pushSubscriptionId} vanished while it was read back`);
    }
    return subscription;
  }
}
