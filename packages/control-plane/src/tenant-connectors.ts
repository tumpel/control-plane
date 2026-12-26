import {
  type ConnectorAccessTokenSchema,
  type ConnectorAuthorizationSchema,
  ConnectorSchema,
  ConnectorStatusSchema,
  type ConnectorWebhookSchema,
  type SetStaticTokenResultSchema,
} from "@tumpel/schemas";
import { and, count, eq, inArray, lte, ne, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { z } from "zod";
import {
  authorizeUrl,
  type Bundle,
  BundleSchema,
  CALLBACK_BUDGET_MS,
  CALLBACK_PATH,
  discover,
  exchangeCode,
  needsRefresh,
  REFRESH_MARGIN_MS,
  refreshBundle,
  register,
  STATE_PURPOSE,
  type StateClaims,
  singleFlight,
} from "./connector-oauth.ts";
import { RECALL_CONNECTOR_NAME } from "./connector-rows.ts";
import { deleteWebhookRegistration } from "./connector-webhook-discovery.ts";
import { sha256Hex } from "./crypto.ts";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { seal, unseal } from "./envelope.ts";
import { type Fetch, signState } from "./github.ts";
import { newId } from "./id.ts";
import { keyStoreOf } from "./key-store.ts";
import { keyset, NAMED_ORDER, orderedBy, PAGE_LIMIT, type Page, pageItems, pageOf, searched } from "./paging.ts";
import { pkcePair } from "./provider-connect.ts";
import type { TenantInput, TenantResult } from "./tenant-api.ts";
import { TenantMistralSignIns } from "./tenant-mistral-sign-ins";
import { TUMPEL_CONNECTOR_ID } from "./turn-token.ts";

export type Connector = z.infer<typeof ConnectorSchema>;
export type ConnectorAuthorization = z.infer<typeof ConnectorAuthorizationSchema>;
export type ConnectorAccessToken = z.infer<typeof ConnectorAccessTokenSchema>;
type ConnectorStatus = z.infer<typeof ConnectorStatusSchema>;
type FailureReason = Extract<ConnectorStatus, { state: "AuthorizationFailed" }>["reason"];
type ConnectorWebhook = z.infer<typeof ConnectorWebhookSchema>;

export type ConnectorWritten = z.infer<typeof SetStaticTokenResultSchema>["written"];
type ConnectorMetadataWritten = Exclude<ConnectorWritten, { kind: "RecallAccountConflict" }>;
export type ConnectorDeleted =
  | { kind: "Deleted" }
  | { kind: "NotFound" }
  | { kind: "Changed" }
  | { kind: "InUse"; detail: string };
export type ConnectorAuthorizeStarted =
  | { kind: "Started"; authorization: ConnectorAuthorization }
  | { kind: "NotFound" }
  | { kind: "Changed" }
  | { kind: "DiscoveryFailed" | "RegistrationUnsupported"; detail: string };
export type ConnectorCallbackSettled = { kind: "Connected"; name: string } | { kind: "NotConnected"; detail: string };
export type ConnectorCallback =
  | { kind: "Code"; code: string; issuer: string | null }
  | { kind: "Error"; error: string };
export type ConnectorTokenServed =
  | { kind: "Served"; token: ConnectorAccessToken }
  | { kind: "Refused" }
  | { kind: "NotRunning" }
  | { kind: "NoCredential"; name: string }
  | { kind: "RefreshFailed"; detail: string };

const {
  connectorAuthorizationFailures,
  connectorAuthorizations,
  connectorDisconnections,
  connectorNames,
  connectorWebhookEvents,
  connectorWebhookFailures,
  connectorWebhookRegistrations,
  connectorWebhooks,
  oauthConnectorGrants,
  oauthConnectors,
  personaConnectors,
  personas,
  recallWebhooks,
  staticConnectorTokens,
  staticConnectors,
  triggerConnectorEvents,
  triggers,
  wakeTriggers,
} = tenantSchema;

type NameRow = {
  connectorId: string;
  name: string;
  url: string;
  auth: "Static" | "OAuth";
  createdAt: number;
  updatedAt: number;
};
type GrantRow = typeof oauthConnectorGrants.$inferSelect;

type NameJoinRow = Omit<NameRow, "url" | "auth"> & {
  staticUrl: string | null;
  oauthUrl: string | null;
  staticId: string | null;
};

const toNameRow = ({ staticUrl, oauthUrl, staticId, ...row }: NameJoinRow): NameRow => {
  const url = staticUrl ?? oauthUrl;
  if (url === null) throw new Error(`connector ${row.connectorId} has neither a static nor an OAuth url`);
  return { ...row, url, auth: staticId === null ? "OAuth" : "Static" };
};

const byConnector = (column: SQLiteColumn) => eq(column, connectorNames.connectorId);
const byConnectorWebhook = (column: SQLiteColumn) => eq(column, connectorWebhooks.connectorId);

const iso = (epochMs: number): string => new Date(epochMs).toISOString();

const credentialContext = (connectorId: string): string => `connector/${connectorId}/credential`;
const verifierContext = (connectorId: string): string => `connector/${connectorId}/verifier`;

const RECONNECT = "an Owner authorizes the connector again with tumpel connector authorize";
const RECALL_ACCOUNT_CONFLICT = "this connector belongs to another recall account; add a new connector";

export type RecallAccount = { origin: string; accountId: string };

const fetcher: Fetch = (url, init) => fetch(url, init);

export abstract class TenantConnectors extends TenantMistralSignIns {
  private readonly refreshes = new Map<string, Promise<ConnectorTokenServed>>();

  private connectorDb(): DurableDb<typeof tenantSchema> {
    return durableDb(this.ctx.storage, tenantSchema);
  }

  private selectConnectorNames() {
    return this.connectorDb()
      .select({
        connectorId: connectorNames.connectorId,
        name: connectorNames.name,
        staticUrl: staticConnectors.url,
        oauthUrl: oauthConnectors.url,
        staticId: staticConnectors.connectorId,
        createdAt: connectorNames.createdAt,
        updatedAt: connectorNames.updatedAt,
      })
      .from(connectorNames)
      .leftJoin(staticConnectors, byConnector(staticConnectors.connectorId))
      .leftJoin(oauthConnectors, byConnector(oauthConnectors.connectorId));
  }

  protected connectorRow(connectorId: string): NameRow | null {
    const row = this.selectConnectorNames().where(eq(connectorNames.connectorId, connectorId)).get();
    return row === undefined ? null : toNameRow(row);
  }

  protected connectorConnectedAt(connectorId: string): number | undefined {
    const db = this.connectorDb();
    return db
      .select({ connectedAt: staticConnectorTokens.connectedAt })
      .from(staticConnectorTokens)
      .where(eq(staticConnectorTokens.connectorId, connectorId))
      .unionAll(
        db
          .select({ connectedAt: oauthConnectorGrants.connectedAt })
          .from(oauthConnectorGrants)
          .where(eq(oauthConnectorGrants.connectorId, connectorId)),
      )
      .get()?.connectedAt;
  }

  protected connectorDisconnectedAt(connectorId: string): number | undefined {
    return this.connectorDb()
      .select({ disconnectedAt: connectorDisconnections.disconnectedAt })
      .from(connectorDisconnections)
      .where(eq(connectorDisconnections.connectorId, connectorId))
      .get()?.disconnectedAt;
  }

  private connectorStatus(connectorId: string, now: number): ConnectorStatus {
    const db = this.connectorDb();
    const disconnectedAt = this.connectorDisconnectedAt(connectorId);
    if (disconnectedAt !== undefined) return { state: "Disconnected", disconnectedAt: iso(disconnectedAt) };
    const connectedAt = this.connectorConnectedAt(connectorId);
    if (connectedAt !== undefined) return { state: "Connected", connectedAt: iso(connectedAt) };
    const failure = db
      .select({
        reason: connectorAuthorizationFailures.reason,
        detail: connectorAuthorizationFailures.detail,
        failedAt: connectorAuthorizationFailures.failedAt,
      })
      .from(connectorAuthorizationFailures)
      .where(eq(connectorAuthorizationFailures.connectorId, connectorId))
      .get();
    if (failure !== undefined) {
      return ConnectorStatusSchema.parse({
        state: "AuthorizationFailed",
        reason: failure.reason,
        detail: failure.detail,
        failedAt: iso(failure.failedAt),
      });
    }
    const lapsed = db
      .select({ callbackDueAt: connectorAuthorizations.callbackDueAt })
      .from(connectorAuthorizations)
      .where(and(eq(connectorAuthorizations.connectorId, connectorId), lte(connectorAuthorizations.callbackDueAt, now)))
      .get();
    if (lapsed !== undefined) {
      return {
        state: "AuthorizationFailed",
        reason: "AuthorizationExpired",
        detail: `no consent reached the control plane within ${CALLBACK_BUDGET_MS / 60_000} minutes; ${RECONNECT} and approve in the browser within that time`,
        failedAt: iso(lapsed.callbackDueAt),
      };
    }
    return { state: "NotConnected" };
  }

  private connectorWebhook(connectorId: string): ConnectorWebhook | undefined {
    const db = this.connectorDb();
    const webhook = db
      .select({
        updatedAt: connectorWebhooks.updatedAt,
        registrationId: connectorWebhookRegistrations.registrationId,
        detail: connectorWebhookFailures.detail,
      })
      .from(connectorWebhooks)
      .leftJoin(connectorWebhookRegistrations, byConnectorWebhook(connectorWebhookRegistrations.connectorId))
      .leftJoin(connectorWebhookFailures, byConnectorWebhook(connectorWebhookFailures.connectorId))
      .where(eq(connectorWebhooks.connectorId, connectorId))
      .get();
    if (webhook === undefined) return undefined;
    const events = db
      .select({ event: connectorWebhookEvents.event })
      .from(connectorWebhookEvents)
      .where(eq(connectorWebhookEvents.connectorId, connectorId))
      .orderBy(connectorWebhookEvents.event)
      .all()
      .map((row) => row.event);
    const { updatedAt, registrationId, detail } = webhook;
    if (registrationId !== null && detail === null) return { state: "Registered", events, updatedAt };
    if (registrationId === null && detail !== null) return { state: "Failed", events, detail, updatedAt };
    throw new Error(`connector ${connectorId} holds both a webhook registration and a failure or neither`);
  }

  private presentConnector(tenantId: string, row: NameRow, now: number): Connector {
    const webhook = this.connectorWebhook(row.connectorId);
    return ConnectorSchema.parse({
      auth: row.auth,
      connectorId: row.connectorId,
      tenantId,
      name: row.name,
      url: row.url,
      status: this.connectorStatus(row.connectorId, now),
      ...(webhook === undefined ? {} : { webhook }),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }

  protected pageConnectors({
    tenantId,
    now,
    search,
    order = "CreatedDescending",
    limit = PAGE_LIMIT,
    after,
    withTotal,
  }: TenantInput<"listConnectors">): TenantResult<"listConnectors"> {
    const matches = searched(
      search,
      connectorNames.name,
      sql`coalesce(${staticConnectors.url}, ${oauthConnectors.url})`,
    );
    const page = (): Page<NameJoinRow> => {
      if (order.startsWith("Status")) {
        const rows = this.selectConnectorNames().where(matches).all();
        return pageItems(rows, { order, limit, after }, ({ connectorId }) => ({
          id: connectorId,
          key: this.connectorStatus(connectorId, now).state,
        }));
      }
      const field = orderedBy(order, NAMED_ORDER);
      const { where, orderBy } = keyset(order, connectorNames[field], connectorNames.connectorId, after);
      const rows = this.selectConnectorNames()
        .where(and(matches, where))
        .orderBy(...orderBy)
        .limit(limit + 1)
        .all();
      return pageOf(
        rows,
        limit,
        order,
        (row) => ({ id: row.connectorId, key: row[field] }),
        (row) => row,
      );
    };
    const { items, nextCursor } = page();
    const total = withTotal
      ? this.connectorDb()
          .select({ total: count() })
          .from(this.selectConnectorNames().where(matches).as("matches"))
          .get()?.total
      : undefined;
    return { connectors: items.map((row) => this.presentConnector(tenantId, toNameRow(row), now)), nextCursor, total };
  }

  protected getConnector(tenantId: string, connectorId: string, now: number): Connector | null {
    const row = this.connectorRow(connectorId);
    return row === null ? null : this.presentConnector(tenantId, row, now);
  }

  private nameTaken(name: string, connectorId: string): boolean {
    const row = this.connectorDb()
      .select({ connectorId: connectorNames.connectorId })
      .from(connectorNames)
      .where(and(eq(connectorNames.name, name), ne(connectorNames.connectorId, connectorId)))
      .get();
    return row !== undefined;
  }

  protected createConnector(
    tenantId: string,
    auth: "Static" | "OAuth",
    name: string,
    url: string,
    now: number,
  ): ConnectorMetadataWritten {
    const connectorId = newId();
    if (this.nameTaken(name, connectorId)) return { kind: "NameTaken" };
    const db = this.connectorDb();
    this.records.transaction(() => {
      db.insert(connectorNames).values({ connectorId, name, createdAt: now, updatedAt: now }).run();
      if (auth === "Static") db.insert(staticConnectors).values({ connectorId, url }).run();
      if (auth === "OAuth") db.insert(oauthConnectors).values({ connectorId, url }).run();
    });
    return this.written(tenantId, connectorId, now);
  }

  private written(tenantId: string, connectorId: string, now: number): ConnectorMetadataWritten {
    const connector = this.getConnector(tenantId, connectorId, now);
    return connector === null ? { kind: "NotFound" } : { kind: "Written", connector };
  }

  private advance(connectorId: string, updatedAt: number, now: number): boolean {
    const advanced = this.connectorDb()
      .update(connectorNames)
      .set({ updatedAt: Math.max(now, updatedAt + 1) })
      .where(and(eq(connectorNames.connectorId, connectorId), eq(connectorNames.updatedAt, updatedAt)))
      .returning({ connectorId: connectorNames.connectorId })
      .all();
    return advanced.length === 1;
  }

  protected renameConnector(
    tenantId: string,
    connectorId: string,
    updatedAt: number,
    name: string,
    now: number,
  ): ConnectorMetadataWritten {
    if (this.connectorRow(connectorId) === null) return { kind: "NotFound" };
    if (this.nameTaken(name, connectorId)) return { kind: "NameTaken" };
    const renamed = this.records.transaction(() => {
      if (!this.advance(connectorId, updatedAt, now)) return false;
      this.connectorDb().update(connectorNames).set({ name }).where(eq(connectorNames.connectorId, connectorId)).run();
      return true;
    });
    return renamed ? this.written(tenantId, connectorId, now) : { kind: "Changed" };
  }

  private runningTurnsUsing(connectorId: string): string[] {
    return this.records
      .openSessions()
      .filter((session) => session.details.connectorIds.includes(connectorId))
      .flatMap((session) => this.records.openTurns(session))
      .filter((turn) => turn.state === "Running")
      .map((turn) => turn.turnId)
      .sort();
  }

  protected deleteConnector(connectorId: string, updatedAt: number): ConnectorDeleted {
    const db = this.connectorDb();
    if (this.connectorRow(connectorId) === null) return { kind: "NotFound" };
    const listing = db
      .select({ name: personas.name })
      .from(personas)
      .innerJoin(personaConnectors, eq(personaConnectors.personaId, personas.personaId))
      .where(eq(personaConnectors.connectorId, connectorId))
      .orderBy(personas.name)
      .all()
      .map((row) => row.name);
    if (listing.length > 0) return { kind: "InUse", detail: `the persona ${listing.join(", ")} lists it` };
    const running = this.runningTurnsUsing(connectorId);
    if (running.length > 0) return { kind: "InUse", detail: `the running turn ${running.join(", ")} uses it` };
    const deleted = this.records.transaction(() => {
      const current = and(eq(connectorNames.connectorId, connectorId), eq(connectorNames.updatedAt, updatedAt));
      if (
        db.select({ connectorId: connectorNames.connectorId }).from(connectorNames).where(current).get() === undefined
      ) {
        return false;
      }
      const listening = db
        .select({ triggerId: triggerConnectorEvents.triggerId })
        .from(triggerConnectorEvents)
        .where(eq(triggerConnectorEvents.connectorId, connectorId));
      this.removeWakes(eq(sql`json_extract(${wakeTriggers.details}, '$.connectorId')`, connectorId));
      db.delete(triggers).where(inArray(triggers.triggerId, listening)).run();
      db.delete(connectorNames).where(current).run();
      return true;
    });
    return deleted ? { kind: "Deleted" } : { kind: "Changed" };
  }

  private recallAccount(row: NameRow | null, accessToken: string): Promise<RecallAccount> | null {
    return row?.name === RECALL_CONNECTOR_NAME ? this.readRecallAccount(new URL(row.url).origin, accessToken) : null;
  }

  protected abstract readRecallAccount(origin: string, accessToken: string): Promise<RecallAccount>;

  private recallAccountConflict(connectorId: string, account: RecallAccount): boolean {
    const webhook = this.connectorDb()
      .select({ origin: recallWebhooks.origin, accountId: recallWebhooks.accountId })
      .from(recallWebhooks)
      .where(eq(recallWebhooks.connectorId, connectorId))
      .get();
    return webhook !== undefined && (webhook.origin !== account.origin || webhook.accountId !== account.accountId);
  }

  protected abstract attachRecallWebhook(
    tenantId: string,
    connectorId: string,
    account: RecallAccount,
    connectedAt: number,
  ): Promise<void>;

  protected abstract attachConnectorWebhook(tenantId: string, connectorId: string, connectedAt: number): Promise<void>;

  private async attachWebhook(
    tenantId: string,
    connectorId: string,
    account: RecallAccount | null,
    connectedAt: number,
  ): Promise<void> {
    if (account !== null) await this.attachRecallWebhook(tenantId, connectorId, account, connectedAt);
    else await this.attachConnectorWebhook(tenantId, connectorId, connectedAt);
  }

  protected async setStaticToken(
    tenantId: string,
    connectorId: string,
    updatedAt: number,
    value: string,
    now: number,
  ): Promise<ConnectorWritten> {
    const row = this.connectorRow(connectorId);
    if (row === null || row.auth !== "Static") return { kind: "NotFound" };
    const sealed = await seal(await this.dataKey(), value, credentialContext(connectorId));
    const account = await this.recallAccount(row, value);
    if (account !== null && this.recallAccountConflict(connectorId, account)) return { kind: "RecallAccountConflict" };
    const connectedAt = Math.max(now, updatedAt + 1);
    const db = this.connectorDb();
    const set = this.records.transaction(() => {
      if (!this.advance(connectorId, updatedAt, now)) return false;
      const token = { tokenSealed: sealed, connectedAt };
      db.insert(staticConnectorTokens)
        .values({ connectorId, ...token })
        .onConflictDoUpdate({ target: staticConnectorTokens.connectorId, set: token })
        .run();
      db.delete(connectorDisconnections).where(eq(connectorDisconnections.connectorId, connectorId)).run();
      return true;
    });
    if (!set) return { kind: "Changed" };
    const written = this.written(tenantId, connectorId, now);
    await this.attachWebhook(tenantId, connectorId, account, connectedAt);
    return written;
  }

  protected async clearConnectorCredential(
    tenantId: string,
    connectorId: string,
    updatedAt: number,
    now: number,
  ): Promise<ConnectorMetadataWritten> {
    if (this.connectorRow(connectorId) === null) return { kind: "NotFound" };
    const db = this.connectorDb();
    const registration = db
      .select({ deleteUrl: connectorWebhookRegistrations.deleteUrl })
      .from(connectorWebhookRegistrations)
      .where(eq(connectorWebhookRegistrations.connectorId, connectorId))
      .get();
    const served = registration === undefined ? null : await this.connectorToken(connectorId, now);
    const cleared = this.records.transaction(() => {
      if (!this.advance(connectorId, updatedAt, now)) return false;
      db.delete(connectorWebhooks).where(eq(connectorWebhooks.connectorId, connectorId)).run();
      db.delete(connectorAuthorizations).where(eq(connectorAuthorizations.connectorId, connectorId)).run();
      db.insert(connectorDisconnections)
        .values({ connectorId, disconnectedAt: now })
        .onConflictDoNothing({ target: connectorDisconnections.connectorId })
        .run();
      this.releaseConnectors();
      return true;
    });
    if (!cleared) return { kind: "Changed" };
    if (registration !== undefined && served?.kind === "Served") {
      await deleteWebhookRegistration(fetcher, registration.deleteUrl, served.token.accessToken);
    }
    return this.written(tenantId, connectorId, now);
  }

  protected async startConnectorAuthorization(
    tenantId: string,
    principalId: string,
    connectorId: string,
    updatedAt: number,
    controlPlaneOrigin: string,
    now: number,
  ): Promise<ConnectorAuthorizeStarted> {
    const row = this.connectorRow(connectorId);
    if (row === null || row.auth !== "OAuth") return { kind: "NotFound" };
    if (row.updatedAt !== updatedAt) return { kind: "Changed" };
    const found = await discover(fetcher, row.url);
    if (found.kind !== "Discovered") return found;
    const { discovered } = found;
    const redirectUri = `${controlPlaneOrigin}${CALLBACK_PATH}`;
    const registered = await register(fetcher, discovered.registrationEndpoint, redirectUri);
    if (registered.kind !== "Registered") return registered;
    const connectorAuthorizationId = newId();
    const claims: StateClaims = {
      purpose: "ConnectorAuthorization",
      tenantId,
      connectorId,
      connectorAuthorizationId,
      principalId,
    };
    const state = await signState(await keyStoreOf(this.env).signingKey(STATE_PURPOSE), claims);
    const { verifier, challenge } = await pkcePair();
    const sealed = await seal(await this.dataKey(), verifier, verifierContext(connectorId));
    const dueAt = now + CALLBACK_BUDGET_MS;
    const stateHash = await sha256Hex(state);
    const db = this.connectorDb();
    const started = this.records.transaction(() => {
      if (!this.advance(connectorId, updatedAt, now)) return false;
      db.delete(connectorAuthorizations).where(eq(connectorAuthorizations.connectorId, connectorId)).run();
      db.insert(connectorAuthorizations)
        .values({
          connectorAuthorizationId,
          connectorId,
          principalId,
          stateHash,
          issuer: discovered.issuer,
          tokenEndpoint: discovered.tokenEndpoint,
          clientId: registered.clientId,
          resource: discovered.resource,
          redirectUri,
          verifierSealed: sealed,
          callbackDueAt: dueAt,
          createdAt: now,
        })
        .run();
      return true;
    });
    if (!started) return { kind: "Changed" };
    return {
      kind: "Started",
      authorization: {
        connectorAuthorizationId,
        connectorId,
        authorizeUrl: authorizeUrl(discovered, { clientId: registered.clientId, redirectUri, challenge, state }),
        callbackDueAt: iso(dueAt),
      },
    };
  }

  private failConnectorAuthorization(
    connectorId: string,
    reason: FailureReason,
    detail: string,
    now: number,
  ): ConnectorCallbackSettled {
    const failure = { reason, detail, failedAt: now };
    this.connectorDb()
      .insert(connectorAuthorizationFailures)
      .values({ connectorId, ...failure })
      .onConflictDoUpdate({ target: connectorAuthorizationFailures.connectorId, set: failure })
      .run();
    return { kind: "NotConnected", detail };
  }

  protected async connectorCallback(
    claims: StateClaims,
    stateHash: string,
    callback: ConnectorCallback,
    initiatorIsOwner: boolean,
    now: number,
  ): Promise<ConnectorCallbackSettled> {
    const db = this.connectorDb();
    const attempt = db
      .select({
        connectorAuthorizationId: connectorAuthorizations.connectorAuthorizationId,
        connectorId: connectorAuthorizations.connectorId,
        issuer: connectorAuthorizations.issuer,
        tokenEndpoint: connectorAuthorizations.tokenEndpoint,
        clientId: connectorAuthorizations.clientId,
        resource: connectorAuthorizations.resource,
        redirectUri: connectorAuthorizations.redirectUri,
        verifierSealed: connectorAuthorizations.verifierSealed,
        callbackDueAt: connectorAuthorizations.callbackDueAt,
      })
      .from(connectorAuthorizations)
      .where(
        and(
          eq(connectorAuthorizations.stateHash, stateHash),
          eq(connectorAuthorizations.connectorAuthorizationId, claims.connectorAuthorizationId),
          eq(connectorAuthorizations.connectorId, claims.connectorId),
        ),
      )
      .get();
    if (attempt === undefined) {
      return {
        kind: "NotConnected",
        detail: `this authorization was already used, replaced by a newer one or cancelled; ${RECONNECT}`,
      };
    }
    db.delete(connectorAuthorizations)
      .where(eq(connectorAuthorizations.connectorAuthorizationId, attempt.connectorAuthorizationId))
      .run();
    const { connectorId } = attempt;
    if (now > attempt.callbackDueAt) {
      return this.failConnectorAuthorization(
        connectorId,
        "AuthorizationExpired",
        `consent arrived after the ${CALLBACK_BUDGET_MS / 60_000} minutes an authorization lasts; ${RECONNECT} and approve within that time`,
        now,
      );
    }
    if (!initiatorIsOwner) {
      return this.failConnectorAuthorization(
        connectorId,
        "AuthorizationDenied",
        `the person who started this authorization is no longer an Owner of the tenant; ${RECONNECT}`,
        now,
      );
    }
    if (callback.kind === "Error") {
      return this.failConnectorAuthorization(
        connectorId,
        "AuthorizationDenied",
        `the provider answered ${callback.error} instead of a code, as it does when consent is declined; ${RECONNECT} and approve the request`,
        now,
      );
    }
    if (callback.issuer !== null && callback.issuer !== attempt.issuer) {
      return this.failConnectorAuthorization(
        connectorId,
        "AuthorizationDenied",
        `the callback names the issuer ${callback.issuer}, and this authorization went to ${attempt.issuer}; ${RECONNECT}`,
        now,
      );
    }
    const verifier = await unseal(
      await this.dataKey(),
      attempt.verifierSealed,
      verifierContext(connectorId),
      RECONNECT,
    );
    const endpoints = { issuer: attempt.issuer, resource: attempt.resource, tokenEndpoint: attempt.tokenEndpoint };
    const exchanged = await exchangeCode(
      fetcher,
      endpoints,
      { clientId: attempt.clientId, code: callback.code, verifier, redirectUri: attempt.redirectUri },
      now,
    );
    if (exchanged.kind !== "Issued") {
      return this.failConnectorAuthorization(
        connectorId,
        "TokenExchangeFailed",
        `${exchanged.detail}; ${RECONNECT}`,
        now,
      );
    }
    const sealed = await seal(await this.dataKey(), JSON.stringify(exchanged.bundle), credentialContext(connectorId));
    const account = await this.recallAccount(this.connectorRow(connectorId), exchanged.bundle.accessToken);
    if (account !== null && this.recallAccountConflict(connectorId, account)) {
      return this.failConnectorAuthorization(connectorId, "RecallAccountConflict", RECALL_ACCOUNT_CONFLICT, now);
    }
    const row = this.connectorRow(connectorId);
    const connectedAt = Math.max(Date.now(), (row?.updatedAt ?? -1) + 1);
    this.records.transaction(() => {
      const grant = {
        issuer: attempt.issuer,
        tokenEndpoint: attempt.tokenEndpoint,
        clientId: attempt.clientId,
        resource: attempt.resource,
        bundleSealed: sealed,
        connectedAt,
        updatedAt: connectedAt,
      };
      db.insert(oauthConnectorGrants)
        .values({ connectorId, ...grant })
        .onConflictDoUpdate({ target: oauthConnectorGrants.connectorId, set: grant })
        .run();
      db.delete(connectorAuthorizationFailures)
        .where(eq(connectorAuthorizationFailures.connectorId, connectorId))
        .run();
      db.delete(connectorDisconnections).where(eq(connectorDisconnections.connectorId, connectorId)).run();
      db.update(connectorNames)
        .set({ updatedAt: connectedAt })
        .where(eq(connectorNames.connectorId, connectorId))
        .run();
    });
    await this.attachWebhook(claims.tenantId, connectorId, account, connectedAt);
    return { kind: "Connected", name: row?.name ?? connectorId };
  }

  protected async serveConnectorToken(turnId: string, connectorId: string, now: number): Promise<ConnectorTokenServed> {
    if (connectorId === TUMPEL_CONNECTOR_ID) return this.serveTurnToken(turnId);
    const turn = this.records.turn(turnId);
    const session = turn === null ? null : this.records.session(turn.sessionId);
    if (turn === null || !session?.details.connectorIds.includes(connectorId)) return { kind: "Refused" };
    if (turn.state !== "Running") return { kind: "NotRunning" };
    return this.connectorToken(connectorId, now);
  }

  protected turnInBox(turnId: string, boxId: string): TenantResult<"turnInBox">["admission"] {
    const turn = this.records.turn(turnId);
    if (turn?.boxId !== boxId) return "Refused";
    return turn.state === "Running" ? "Running" : "NotRunning";
  }

  protected async connectorToken(connectorId: string, now: number): Promise<ConnectorTokenServed> {
    const row = this.connectorRow(connectorId);
    if (row === null) return { kind: "Refused" };
    if (row.auth === "OAuth") {
      const grant = this.connectorDb()
        .select()
        .from(oauthConnectorGrants)
        .where(eq(oauthConnectorGrants.connectorId, connectorId))
        .get();
      if (grant === undefined) return { kind: "NoCredential", name: row.name };
      return singleFlight(this.refreshes, `${connectorId}/${grant.connectedAt}`, () =>
        this.oauthToken(connectorId, row.name, grant, now),
      );
    }
    const token = this.connectorDb()
      .select({ tokenSealed: staticConnectorTokens.tokenSealed })
      .from(staticConnectorTokens)
      .where(eq(staticConnectorTokens.connectorId, connectorId))
      .get();
    if (token === undefined) return { kind: "NoCredential", name: row.name };
    const accessToken = await unseal(
      await this.dataKey(),
      token.tokenSealed,
      credentialContext(connectorId),
      RECONNECT,
    );
    return { kind: "Served", token: { accessToken } };
  }

  private async oauthToken(
    connectorId: string,
    name: string,
    grant: GrantRow,
    now: number,
  ): Promise<ConnectorTokenServed> {
    const db = this.connectorDb();
    const bundle = await this.grantBundle(connectorId, grant.bundleSealed);
    if (!needsRefresh(bundle, now)) return this.served(bundle, name, now);
    if (bundle.kind !== "Refreshable")
      throw new Error(`connector ${connectorId} needs a refresh and holds no refresh token`);
    const endpoints = { issuer: grant.issuer, resource: grant.resource, tokenEndpoint: grant.tokenEndpoint };
    const refreshed = await refreshBundle(fetcher, endpoints, grant.clientId, bundle.refreshToken, now);
    if (refreshed.kind === "InvalidGrant") {
      const detail = `${grant.issuer} refused the stored grant of connector ${name}; ${RECONNECT}`;
      this.records.transaction(() => {
        const deleted = db
          .delete(oauthConnectorGrants)
          .where(
            and(
              eq(oauthConnectorGrants.connectorId, connectorId),
              eq(oauthConnectorGrants.connectedAt, grant.connectedAt),
            ),
          )
          .returning({ connectorId: oauthConnectorGrants.connectorId })
          .all();
        if (deleted.length === 0) return;
        db.delete(connectorWebhooks).where(eq(connectorWebhooks.connectorId, connectorId)).run();
        this.failConnectorAuthorization(connectorId, "RefreshRefused", detail, Date.now());
      });
      return { kind: "RefreshFailed", detail };
    }
    if (refreshed.kind !== "Issued") {
      return { kind: "RefreshFailed", detail: `the refresh of connector ${name} failed: ${refreshed.detail}` };
    }
    const sealed = await seal(await this.dataKey(), JSON.stringify(refreshed.bundle), credentialContext(connectorId));
    db.update(oauthConnectorGrants)
      .set({ bundleSealed: sealed, updatedAt: Date.now() })
      .where(
        and(
          eq(oauthConnectorGrants.connectorId, connectorId),
          eq(oauthConnectorGrants.connectedAt, grant.connectedAt),
          eq(oauthConnectorGrants.updatedAt, grant.updatedAt),
        ),
      )
      .run();
    return this.served(refreshed.bundle, name, now);
  }

  protected async storedConnectorToken(connectorId: string, now: number): Promise<string | null> {
    const grant = this.connectorDb()
      .select({ bundleSealed: oauthConnectorGrants.bundleSealed })
      .from(oauthConnectorGrants)
      .where(eq(oauthConnectorGrants.connectorId, connectorId))
      .get();
    if (grant === undefined) return null;
    const bundle = await this.grantBundle(connectorId, grant.bundleSealed).catch(() => null);
    if (bundle === null || bundle.expiresAt === null || bundle.expiresAt - now <= REFRESH_MARGIN_MS) return null;
    return bundle.accessToken;
  }

  private async grantBundle(connectorId: string, sealed: string): Promise<Bundle> {
    return BundleSchema.parse(
      JSON.parse(await unseal(await this.dataKey(), sealed, credentialContext(connectorId), RECONNECT)),
    );
  }

  private served(bundle: Bundle, name: string, now: number): ConnectorTokenServed {
    if (bundle.expiresAt === null) return { kind: "Served", token: { accessToken: bundle.accessToken } };
    if (bundle.expiresAt <= now) {
      return {
        kind: "RefreshFailed",
        detail: `the access token of connector ${name} expired and the provider gave no refresh token; ${RECONNECT}`,
      };
    }
    return { kind: "Served", token: { accessToken: bundle.accessToken, expiresAt: iso(bundle.expiresAt) } };
  }

  protected unknownConnectors(connectorIds: readonly string[]): string[] {
    const known = new Set(
      this.connectorDb()
        .select({ connectorId: connectorNames.connectorId })
        .from(connectorNames)
        .all()
        .map((row) => row.connectorId),
    );
    return connectorIds.filter((connectorId) => !known.has(connectorId));
  }
}
