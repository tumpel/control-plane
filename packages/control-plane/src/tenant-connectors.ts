import {
  type ConnectorAccessTokenSchema,
  type ConnectorAuthorizationSchema,
  ConnectorSchema,
  type ConnectorStatusSchema,
  RecallWakeRefusalSchema,
  type SetStaticTokenResultSchema,
} from "@tumpel/schemas";
import { and, eq, notExists, sql } from "drizzle-orm";
import type { z } from "zod";
import { boundedTo } from "./bounded-detail.ts";
import {
  authorizeUrl,
  type Bundle,
  BundleSchema,
  CALLBACK_BUDGET_MS,
  CALLBACK_PATH,
  discover,
  exchangeCode,
  needsRefresh,
  pkcePair,
  REFRESH_MARGIN_MS,
  refreshBundle,
  register,
  STATE_PURPOSE,
  type StateClaims,
  singleFlight,
} from "./connector-oauth.ts";
import { RECALL_CONNECTOR_NAME, releaseConnectorCredentials } from "./connector-rows.ts";
import { sha256Hex } from "./crypto.ts";
import { durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { seal, unseal } from "./envelope.ts";
import { type Fetch, signState } from "./github.ts";
import { keyStoreOf } from "./key-store.ts";
import {
  deleteRecallWebhook,
  type RecallAccount,
  type RecallWorkEvent,
  readRecallAccount,
  readRecallEvents,
  recallWebhookPath,
  registerRecallWebhook,
} from "./recall-webhooks.ts";
import { sendFailure } from "./sessions.ts";
import { apiOriginOf } from "./settings.ts";
import { TenantOpenRouterAuthorizations } from "./tenant-openrouter-authorizations";
import type { Claim } from "./tenant-sessions.ts";
import { TUMPEL_CONNECTOR_ID } from "./turn-token.ts";

export type Connector = z.infer<typeof ConnectorSchema>;
export type ConnectorAuthorization = z.infer<typeof ConnectorAuthorizationSchema>;
export type ConnectorAccessToken = z.infer<typeof ConnectorAccessTokenSchema>;
type ConnectorStatus = z.infer<typeof ConnectorStatusSchema>;
type FailureReason = Extract<ConnectorStatus, { state: "AuthorizationFailed" }>["reason"];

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

type NameRow = {
  connector_id: string;
  name: string;
  url: string;
  auth: "Static" | "OAuth";
  created_at: number;
  updated_at: number;
};
type GrantRow = {
  issuer: string;
  token_endpoint: string;
  client_id: string;
  resource: string;
  bundle_sealed: string;
  connected_at: number;
  updated_at: number;
};
type AuthorizationRow = {
  connector_authorization_id: string;
  connector_id: string;
  principal_id: string;
  issuer: string;
  token_endpoint: string;
  client_id: string;
  resource: string;
  redirect_uri: string;
  verifier_sealed: string;
  callback_due_at: number;
};

const NAME_SELECT = `SELECT n.connector_id, n.name, COALESCE(s.url, o.url) AS url,
  CASE WHEN s.connector_id IS NULL THEN 'OAuth' ELSE 'Static' END AS auth, n.created_at, n.updated_at
  FROM connector_names n LEFT JOIN static_connectors s USING (connector_id) LEFT JOIN oauth_connectors o USING (connector_id)`;

const iso = (epochMs: number): string => new Date(epochMs).toISOString();

const credentialContext = (connectorId: string): string => `connector/${connectorId}/credential`;
const verifierContext = (connectorId: string): string => `connector/${connectorId}/verifier`;

const RECONNECT = "an Owner authorizes the connector again with tumpel connector authorize";
const RECALL_ACCOUNT_CONFLICT = "this connector belongs to another recall account; add a new connector";

const fetcher: Fetch = (url, init) => fetch(url, init);

const recallPrompt = (event: RecallWorkEvent): string => {
  const { actor, items, threads, projectId, type, seq } = event;
  const subjects = [...items, ...threads.map((id) => `thread ${id}`), ...(projectId === undefined ? [] : [projectId])];
  const subject = subjects.length === 0 ? "" : ` on ${subjects.join(", ")}`;
  return `recall: ${type}${subject} by ${actor.kind} ${JSON.stringify(actor.id)} (event ${seq}). Read it with recall_work_item / recall_inbox_thread and act if it concerns you.`;
};

export class TenantConnectors extends TenantOpenRouterAuthorizations {
  private readonly refreshes = new Map<string, Promise<ConnectorTokenServed>>();

  private connectorRow(connectorId: string): NameRow | null {
    const [row] = this.ctx.storage.sql.exec<NameRow>(`${NAME_SELECT} WHERE n.connector_id = ?`, connectorId).toArray();
    return row ?? null;
  }

  private connectorConnectedAt(connectorId: string): number | undefined {
    const [connected] = this.ctx.storage.sql
      .exec<{ connected_at: number }>(
        `SELECT connected_at FROM static_connector_tokens WHERE connector_id = ?1
        UNION ALL SELECT connected_at FROM oauth_connector_grants WHERE connector_id = ?1`,
        connectorId,
      )
      .toArray();
    return connected?.connected_at;
  }

  private connectorStatus(connectorId: string, now: number): ConnectorStatus {
    const sql = this.ctx.storage.sql;
    const [disconnected] = sql
      .exec<{ disconnected_at: number }>(
        "SELECT disconnected_at FROM connector_disconnections WHERE connector_id = ?",
        connectorId,
      )
      .toArray();
    if (disconnected !== undefined) return { state: "Disconnected", disconnectedAt: iso(disconnected.disconnected_at) };
    const connectedAt = this.connectorConnectedAt(connectorId);
    if (connectedAt !== undefined) return { state: "Connected", connectedAt: iso(connectedAt) };
    const [failure] = sql
      .exec<{ reason: FailureReason; detail: string; failed_at: number }>(
        "SELECT reason, detail, failed_at FROM connector_authorization_failures WHERE connector_id = ?",
        connectorId,
      )
      .toArray();
    if (failure !== undefined) {
      return {
        state: "AuthorizationFailed",
        reason: failure.reason,
        detail: failure.detail,
        failedAt: iso(failure.failed_at),
      };
    }
    const [lapsed] = sql
      .exec<{ callback_due_at: number }>(
        "SELECT callback_due_at FROM connector_authorizations WHERE connector_id = ? AND callback_due_at <= ?",
        connectorId,
        now,
      )
      .toArray();
    if (lapsed !== undefined) {
      return {
        state: "AuthorizationFailed",
        reason: "AuthorizationExpired",
        detail: `no consent reached the control plane within ${CALLBACK_BUDGET_MS / 60_000} minutes; ${RECONNECT} and approve in the browser within that time`,
        failedAt: iso(lapsed.callback_due_at),
      };
    }
    return { state: "NotConnected" };
  }

  private presentConnector(tenantId: string, row: NameRow, now: number): Connector {
    return ConnectorSchema.parse({
      auth: row.auth,
      connectorId: row.connector_id,
      tenantId,
      name: row.name,
      url: row.url,
      status: this.connectorStatus(row.connector_id, now),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }

  protected listConnectors(tenantId: string, now: number): Connector[] {
    return this.ctx.storage.sql
      .exec<NameRow>(`${NAME_SELECT} ORDER BY n.name`)
      .toArray()
      .map((row) => this.presentConnector(tenantId, row, now));
  }

  protected getConnector(tenantId: string, connectorId: string, now: number): Connector | null {
    const row = this.connectorRow(connectorId);
    return row === null ? null : this.presentConnector(tenantId, row, now);
  }

  private nameTaken(name: string, connectorId: string): boolean {
    const [row] = this.ctx.storage.sql
      .exec("SELECT 1 FROM connector_names WHERE name = ? AND connector_id != ?", name, connectorId)
      .toArray();
    return row !== undefined;
  }

  protected createConnector(
    tenantId: string,
    auth: "Static" | "OAuth",
    name: string,
    url: string,
    now: number,
  ): ConnectorMetadataWritten {
    const connectorId = crypto.randomUUID();
    if (this.nameTaken(name, connectorId)) return { kind: "NameTaken" };
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        "INSERT INTO connector_names (connector_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
        connectorId,
        name,
        now,
        now,
      );
      sql.exec(
        `INSERT INTO ${auth === "Static" ? "static_connectors" : "oauth_connectors"} (connector_id, url) VALUES (?, ?)`,
        connectorId,
        url,
      );
    });
    return this.written(tenantId, connectorId, now);
  }

  private written(tenantId: string, connectorId: string, now: number): ConnectorMetadataWritten {
    const connector = this.getConnector(tenantId, connectorId, now);
    return connector === null ? { kind: "NotFound" } : { kind: "Written", connector };
  }

  private advance(connectorId: string, updatedAt: number, now: number): boolean {
    return (
      this.ctx.storage.sql.exec(
        "UPDATE connector_names SET updated_at = MAX(?, updated_at + 1) WHERE connector_id = ? AND updated_at = ?",
        now,
        connectorId,
        updatedAt,
      ).rowsWritten === 1
    );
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
    const renamed = this.ctx.storage.transactionSync(() => {
      if (!this.advance(connectorId, updatedAt, now)) return false;
      this.ctx.storage.sql.exec("UPDATE connector_names SET name = ? WHERE connector_id = ?", name, connectorId);
      return true;
    });
    return renamed ? this.written(tenantId, connectorId, now) : { kind: "Changed" };
  }

  private runningTurnsUsing(connectorId: string): string[] {
    return this.ctx.storage.sql
      .exec<{ turn_id: string }>(
        `SELECT t.turn_id FROM turns t JOIN session_connectors sc ON sc.session_id = t.session_id
        WHERE sc.connector_id = ? AND t.state = 'Running' ORDER BY t.turn_id`,
        connectorId,
      )
      .toArray()
      .map((row) => row.turn_id);
  }

  protected deleteConnector(connectorId: string, updatedAt: number): ConnectorDeleted {
    const sql = this.ctx.storage.sql;
    if (this.connectorRow(connectorId) === null) return { kind: "NotFound" };
    const personas = sql
      .exec<{ name: string }>(
        "SELECT p.name FROM personas p JOIN persona_connectors pc USING (persona_id) WHERE pc.connector_id = ? ORDER BY p.name",
        connectorId,
      )
      .toArray()
      .map((row) => row.name);
    if (personas.length > 0) return { kind: "InUse", detail: `the persona ${personas.join(", ")} lists it` };
    const turns = this.runningTurnsUsing(connectorId);
    if (turns.length > 0) return { kind: "InUse", detail: `the running turn ${turns.join(", ")} uses it` };
    const deleted = sql.exec(
      "DELETE FROM connector_names WHERE connector_id = ? AND updated_at = ?",
      connectorId,
      updatedAt,
    ).rowsWritten;
    return deleted === 0 ? { kind: "Changed" } : { kind: "Deleted" };
  }

  private recallAccount(row: NameRow | null, accessToken: string): Promise<RecallAccount> | null {
    return row?.name === RECALL_CONNECTOR_NAME ? readRecallAccount(new URL(row.url).origin, accessToken) : null;
  }

  private recallAccountConflict(connectorId: string, account: RecallAccount): boolean {
    const { recallWebhooks } = tenantSchema;
    const webhook = durableDb(this.ctx.storage, tenantSchema)
      .select({ origin: recallWebhooks.origin, accountId: recallWebhooks.accountId })
      .from(recallWebhooks)
      .where(eq(recallWebhooks.connectorId, connectorId))
      .get();
    return webhook !== undefined && (webhook.origin !== account.origin || webhook.accountId !== account.accountId);
  }

  private async attachRecallWebhook(
    tenantId: string,
    connectorId: string,
    account: RecallAccount,
    connectedAt: number,
  ): Promise<void> {
    const served = await this.connectorToken(connectorId, Date.now());
    if (served.kind !== "Served") {
      const detail =
        served.kind === "RefreshFailed" ? served.detail : `connector ${connectorId} has no usable credential`;
      throw new Error(`recall webhook registration failed because ${detail}`);
    }
    const { accessToken } = served.token;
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
    const served = await this.connectorToken(connectorId, Date.now());
    if (served.kind !== "Served") {
      const detail =
        served.kind === "RefreshFailed" ? served.detail : `connector ${connectorId} has no usable credential`;
      throw new Error(`recall catch-up failed because ${detail}`);
    }
    const { webhookId, cursor } = registration;
    const events = await readRecallEvents(new URL(connector.url).origin, served.token.accessToken, webhookId, cursor);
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
        const claim: Claim = () => {
          const current = target();
          if (current === undefined) return { kind: "NotFound" };
          const { state } = current;
          if (state === "Archived" || state === "Failed" || state === "Stopping") return { kind: state };
          return record(null) ? null : { kind: "NotFound" };
        };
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
    const sql = this.ctx.storage.sql;
    const set = this.ctx.storage.transactionSync(() => {
      if (!this.advance(connectorId, updatedAt, now)) return false;
      sql.exec(
        `INSERT INTO static_connector_tokens (connector_id, token_sealed, connected_at) VALUES (?, ?, ?)
        ON CONFLICT (connector_id) DO UPDATE SET token_sealed = excluded.token_sealed, connected_at = excluded.connected_at`,
        connectorId,
        sealed,
        connectedAt,
      );
      sql.exec("DELETE FROM connector_disconnections WHERE connector_id = ?", connectorId);
      return true;
    });
    if (!set) return { kind: "Changed" };
    const written = this.written(tenantId, connectorId, now);
    if (account !== null) await this.attachRecallWebhook(tenantId, connectorId, account, connectedAt);
    return written;
  }

  protected clearConnectorCredential(
    tenantId: string,
    connectorId: string,
    updatedAt: number,
    now: number,
  ): ConnectorMetadataWritten {
    if (this.connectorRow(connectorId) === null) return { kind: "NotFound" };
    const sql = this.ctx.storage.sql;
    const cleared = this.ctx.storage.transactionSync(() => {
      if (!this.advance(connectorId, updatedAt, now)) return false;
      sql.exec("DELETE FROM connector_authorizations WHERE connector_id = ?", connectorId);
      sql.exec(
        "INSERT INTO connector_disconnections (connector_id, disconnected_at) VALUES (?, ?) ON CONFLICT (connector_id) DO NOTHING",
        connectorId,
        now,
      );
      releaseConnectorCredentials(sql);
      return true;
    });
    return cleared ? this.written(tenantId, connectorId, now) : { kind: "Changed" };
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
    if (row.updated_at !== updatedAt) return { kind: "Changed" };
    const found = await discover(fetcher, row.url);
    if (found.kind !== "Discovered") return found;
    const { discovered } = found;
    const redirectUri = `${controlPlaneOrigin}${CALLBACK_PATH}`;
    const registered = await register(fetcher, discovered.registrationEndpoint, redirectUri);
    if (registered.kind !== "Registered") return registered;
    const connectorAuthorizationId = crypto.randomUUID();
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
    const sql = this.ctx.storage.sql;
    const started = this.ctx.storage.transactionSync(() => {
      if (!this.advance(connectorId, updatedAt, now)) return false;
      sql.exec("DELETE FROM connector_authorizations WHERE connector_id = ?", connectorId);
      sql.exec(
        `INSERT INTO connector_authorizations (connector_authorization_id, connector_id, principal_id, state_hash, issuer,
        token_endpoint, client_id, resource, redirect_uri, verifier_sealed, callback_due_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        connectorAuthorizationId,
        connectorId,
        principalId,
        stateHash,
        discovered.issuer,
        discovered.tokenEndpoint,
        registered.clientId,
        discovered.resource,
        redirectUri,
        sealed,
        dueAt,
        now,
      );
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
    this.ctx.storage.sql.exec(
      `INSERT INTO connector_authorization_failures (connector_id, reason, detail, failed_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (connector_id) DO UPDATE SET reason = excluded.reason, detail = excluded.detail, failed_at = excluded.failed_at`,
      connectorId,
      reason,
      detail,
      now,
    );
    return { kind: "NotConnected", detail };
  }

  protected async connectorCallback(
    claims: StateClaims,
    stateHash: string,
    callback: ConnectorCallback,
    initiatorIsOwner: boolean,
    now: number,
  ): Promise<ConnectorCallbackSettled> {
    const sql = this.ctx.storage.sql;
    const [attempt] = sql
      .exec<AuthorizationRow>(
        `SELECT connector_authorization_id, connector_id, principal_id, issuer, token_endpoint, client_id, resource,
        redirect_uri, verifier_sealed, callback_due_at FROM connector_authorizations
        WHERE state_hash = ? AND connector_authorization_id = ? AND connector_id = ?`,
        stateHash,
        claims.connectorAuthorizationId,
        claims.connectorId,
      )
      .toArray();
    if (attempt === undefined) {
      return {
        kind: "NotConnected",
        detail: `this authorization was already used, replaced by a newer one or cancelled; ${RECONNECT}`,
      };
    }
    sql.exec(
      "DELETE FROM connector_authorizations WHERE connector_authorization_id = ?",
      attempt.connector_authorization_id,
    );
    const { connector_id: connectorId } = attempt;
    if (now > attempt.callback_due_at) {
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
      attempt.verifier_sealed,
      verifierContext(connectorId),
      RECONNECT,
    );
    const endpoints = { issuer: attempt.issuer, resource: attempt.resource, tokenEndpoint: attempt.token_endpoint };
    const exchanged = await exchangeCode(
      fetcher,
      endpoints,
      { clientId: attempt.client_id, code: callback.code, verifier, redirectUri: attempt.redirect_uri },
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
    const connectedAt = Math.max(Date.now(), (row?.updated_at ?? -1) + 1);
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        `INSERT INTO oauth_connector_grants (connector_id, issuer, token_endpoint, client_id, resource, bundle_sealed, connected_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (connector_id) DO UPDATE SET issuer = excluded.issuer, token_endpoint = excluded.token_endpoint,
        client_id = excluded.client_id, resource = excluded.resource, bundle_sealed = excluded.bundle_sealed,
        connected_at = excluded.connected_at, updated_at = excluded.updated_at`,
        connectorId,
        attempt.issuer,
        attempt.token_endpoint,
        attempt.client_id,
        attempt.resource,
        sealed,
        connectedAt,
        connectedAt,
      );
      sql.exec("DELETE FROM connector_authorization_failures WHERE connector_id = ?", connectorId);
      sql.exec("DELETE FROM connector_disconnections WHERE connector_id = ?", connectorId);
      sql.exec("UPDATE connector_names SET updated_at = ? WHERE connector_id = ?", connectedAt, connectorId);
    });
    if (account !== null) await this.attachRecallWebhook(claims.tenantId, connectorId, account, connectedAt);
    return { kind: "Connected", name: row?.name ?? connectorId };
  }

  protected async serveConnectorToken(turnId: string, connectorId: string, now: number): Promise<ConnectorTokenServed> {
    if (connectorId === TUMPEL_CONNECTOR_ID) return this.serveTurnToken(turnId);
    const sql = this.ctx.storage.sql;
    const [turn] = sql
      .exec<{ state: string }>(
        `SELECT t.state FROM turns t JOIN session_connectors sc ON sc.session_id = t.session_id
        WHERE t.turn_id = ? AND sc.connector_id = ?`,
        turnId,
        connectorId,
      )
      .toArray();
    if (turn === undefined) return { kind: "Refused" };
    if (turn.state !== "Running") return { kind: "NotRunning" };
    return this.connectorToken(connectorId, now);
  }

  protected async connectorToken(connectorId: string, now: number): Promise<ConnectorTokenServed> {
    const row = this.connectorRow(connectorId);
    if (row === null) return { kind: "Refused" };
    if (row.auth === "OAuth") {
      const [grant] = this.ctx.storage.sql
        .exec<GrantRow>(
          "SELECT issuer, token_endpoint, client_id, resource, bundle_sealed, connected_at, updated_at FROM oauth_connector_grants WHERE connector_id = ?",
          connectorId,
        )
        .toArray();
      if (grant === undefined) return { kind: "NoCredential", name: row.name };
      return singleFlight(this.refreshes, `${connectorId}/${grant.connected_at}`, () =>
        this.oauthToken(connectorId, row.name, grant, now),
      );
    }
    const [token] = this.ctx.storage.sql
      .exec<{ token_sealed: string }>(
        "SELECT token_sealed FROM static_connector_tokens WHERE connector_id = ?",
        connectorId,
      )
      .toArray();
    if (token === undefined) return { kind: "NoCredential", name: row.name };
    const accessToken = await unseal(
      await this.dataKey(),
      token.token_sealed,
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
    const sql = this.ctx.storage.sql;
    const bundle = await this.grantBundle(connectorId, grant.bundle_sealed);
    if (!needsRefresh(bundle, now)) return this.served(bundle, name, now);
    if (bundle.kind !== "Refreshable")
      throw new Error(`connector ${connectorId} needs a refresh and holds no refresh token`);
    const endpoints = { issuer: grant.issuer, resource: grant.resource, tokenEndpoint: grant.token_endpoint };
    const refreshed = await refreshBundle(fetcher, endpoints, grant.client_id, bundle.refreshToken, now);
    if (refreshed.kind === "InvalidGrant") {
      const detail = `${grant.issuer} refused the stored grant of connector ${name}; ${RECONNECT}`;
      this.ctx.storage.transactionSync(() => {
        const deleted = sql.exec(
          "DELETE FROM oauth_connector_grants WHERE connector_id = ? AND connected_at = ?",
          connectorId,
          grant.connected_at,
        ).rowsWritten;
        if (deleted === 1) this.failConnectorAuthorization(connectorId, "RefreshRefused", detail, Date.now());
      });
      return { kind: "RefreshFailed", detail };
    }
    if (refreshed.kind !== "Issued") {
      return { kind: "RefreshFailed", detail: `the refresh of connector ${name} failed: ${refreshed.detail}` };
    }
    const sealed = await seal(await this.dataKey(), JSON.stringify(refreshed.bundle), credentialContext(connectorId));
    sql.exec(
      "UPDATE oauth_connector_grants SET bundle_sealed = ?, updated_at = ? WHERE connector_id = ? AND connected_at = ? AND updated_at = ?",
      sealed,
      Date.now(),
      connectorId,
      grant.connected_at,
      grant.updated_at,
    );
    return this.served(refreshed.bundle, name, now);
  }

  protected async storedConnectorToken(connectorId: string, now: number): Promise<string | null> {
    const [grant] = this.ctx.storage.sql
      .exec<{ bundle_sealed: string }>(
        "SELECT bundle_sealed FROM oauth_connector_grants WHERE connector_id = ?",
        connectorId,
      )
      .toArray();
    if (grant === undefined) return null;
    const bundle = await this.grantBundle(connectorId, grant.bundle_sealed).catch(() => null);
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
      this.ctx.storage.sql
        .exec<{ connector_id: string }>("SELECT connector_id FROM connector_names")
        .toArray()
        .map((row) => row.connector_id),
    );
    return connectorIds.filter((connectorId) => !known.has(connectorId));
  }
}
