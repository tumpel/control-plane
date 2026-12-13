import { OpenRouterAuthorizationSchema } from "@tumpel/schemas";
import { seal, unseal } from "./envelope.ts";
import { type Fetch, signState } from "./github.ts";
import { newId } from "./id.ts";
import { keyStoreOf } from "./key-store.ts";
import {
  authorizeUrl,
  CALLBACK_BUDGET_SECONDS,
  CONNECT_AGAIN,
  callbackUrl,
  exchangeCode,
  exchangeStoppedDetail,
  keyLabelOf,
  notConnectedDetail,
  OPENROUTER_MEMBER,
  OPENROUTER_PROVIDER,
  type OpenRouterAuthorization,
  type OpenRouterAuthorizationFailureReason,
  type OpenRouterCallback,
  STATE_PURPOSE,
  timedOutDetail,
} from "./openrouter-oauth.ts";
import { pkcePair } from "./provider-connect.ts";
import { type ConnectLane, type LivePhase, TenantProviderConnects } from "./tenant-provider-connects";

type AuthorizationRow = {
  openrouter_authorization_id: string;
  principal_id: string;
  secret_set_id: string;
  key_label: string;
  created_at: number;
  updated_at: number;
};

type WaitRow = { authorize_url: string; verifier_sealed: string; callback_due_at: number };
type ExchangeRow = { exchange_due_at: number };
type CompletionRow = { completed_at: number };
type FailureRow = { reason: string; detail: string; failed_at: number };

const LANE: ConnectLane = {
  name: "openrouter_authorization",
  provider: OPENROUTER_PROVIDER,
  member: OPENROUTER_MEMBER,
};

type Phase =
  | { state: "AwaitingCallback"; wait: WaitRow }
  | { state: "Exchanging"; exchange: ExchangeRow }
  | { state: "Completed"; completion: CompletionRow }
  | { state: "Failed"; failure: FailureRow };

export type NewOpenRouterAuthorization = {
  secretSetId: string;
  controlPlaneOrigin: string;
};

export type OpenRouterAuthorizationStarted =
  | { kind: "Started"; authorization: OpenRouterAuthorization }
  | { kind: "NoSecretSet" }
  | { kind: "OtherCredential"; name: string };

export type OpenRouterAuthorizationRead =
  | { kind: "Found"; authorization: OpenRouterAuthorization }
  | { kind: "NotFound" };

export type OpenRouterCallbackSettled = { kind: "Returned"; secretSetId: string } | { kind: "NotFound" };

const SELECT = `SELECT openrouter_authorization_id, principal_id, secret_set_id, key_label, created_at, updated_at
  FROM openrouter_authorizations`;

const verifierContext = (openRouterAuthorizationId: string): string =>
  `openrouter-authorization/${openRouterAuthorizationId}/verifier`;

const iso = (epochMs: number): string => new Date(epochMs).toISOString();

const fetcher: Fetch = (url, init) => fetch(url, init);

const statusOf = (phase: Phase, keyLabel: string): unknown => {
  if (phase.state === "AwaitingCallback") {
    return {
      state: "AwaitingCallback",
      authorizeUrl: phase.wait.authorize_url,
      callbackDueAt: iso(phase.wait.callback_due_at),
    };
  }
  if (phase.state === "Exchanging") {
    return { state: "Exchanging", exchangeDueAt: iso(phase.exchange.exchange_due_at) };
  }
  if (phase.state === "Completed") {
    return {
      state: "Completed",
      keyLabel,
      completedAt: iso(phase.completion.completed_at),
    };
  }
  return {
    state: "Failed",
    reason: phase.failure.reason,
    detail: phase.failure.detail,
    failedAt: iso(phase.failure.failed_at),
  };
};

export abstract class TenantOpenRouterAuthorizations extends TenantProviderConnects {
  private openRouterRow(openRouterAuthorizationId: string): AuthorizationRow | null {
    const [row] = this.ctx.storage.sql
      .exec<AuthorizationRow>(`${SELECT} WHERE openrouter_authorization_id = ?`, openRouterAuthorizationId)
      .toArray();
    return row ?? null;
  }

  private openRouterPhase(openRouterAuthorizationId: string): Phase {
    const sql = this.ctx.storage.sql;
    const [wait] = sql
      .exec<WaitRow>(
        "SELECT authorize_url, verifier_sealed, callback_due_at FROM openrouter_authorization_waits WHERE openrouter_authorization_id = ?",
        openRouterAuthorizationId,
      )
      .toArray();
    if (wait !== undefined) return { state: "AwaitingCallback", wait };
    const [exchange] = sql
      .exec<ExchangeRow>(
        "SELECT exchange_due_at FROM openrouter_authorization_exchanges WHERE openrouter_authorization_id = ?",
        openRouterAuthorizationId,
      )
      .toArray();
    if (exchange !== undefined) return { state: "Exchanging", exchange };
    const [completion] = sql
      .exec<CompletionRow>(
        "SELECT completed_at FROM openrouter_authorization_completions WHERE openrouter_authorization_id = ?",
        openRouterAuthorizationId,
      )
      .toArray();
    if (completion !== undefined) return { state: "Completed", completion };
    const [failure] = sql
      .exec<FailureRow>(
        "SELECT reason, detail, failed_at FROM openrouter_authorization_failures WHERE openrouter_authorization_id = ?",
        openRouterAuthorizationId,
      )
      .toArray();
    if (failure !== undefined) return { state: "Failed", failure };
    throw new Error(`OpenRouter authorization ${openRouterAuthorizationId} has no phase row`);
  }

  private presentOpenRouterAuthorization(tenantId: string, row: AuthorizationRow): OpenRouterAuthorization {
    return OpenRouterAuthorizationSchema.parse({
      openRouterAuthorizationId: row.openrouter_authorization_id,
      tenantId,
      principalId: row.principal_id,
      secretSetId: row.secret_set_id,
      status: statusOf(this.openRouterPhase(row.openrouter_authorization_id), row.key_label),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }

  private failOpenRouterAuthorization(
    openRouterAuthorizationId: string,
    from: LivePhase,
    reason: OpenRouterAuthorizationFailureReason,
    detail: string,
    now: number,
  ): boolean {
    return this.failConnect(LANE, openRouterAuthorizationId, from, reason, detail, now);
  }

  protected async startOpenRouterAuthorization(
    tenantId: string,
    principalId: string,
    input: NewOpenRouterAuthorization,
    now: number,
  ): Promise<OpenRouterAuthorizationStarted> {
    const sql = this.ctx.storage.sql;
    const [set] = sql
      .exec<{ name: string }>("SELECT name FROM secret_sets WHERE secret_set_id = ?", input.secretSetId)
      .toArray();
    if (set === undefined) return { kind: "NoSecretSet" };
    const other = this.otherConnectCredential(LANE, input.secretSetId);
    if (other !== null) return { kind: "OtherCredential", name: other };
    const openRouterAuthorizationId = newId();
    const { verifier, challenge } = await pkcePair();
    const state = await signState(await keyStoreOf(this.env).signingKey(STATE_PURPOSE), {
      purpose: "OpenRouterAuthorization",
      tenantId,
      openRouterAuthorizationId,
    });
    const keyLabel = keyLabelOf(set.name);
    const url = authorizeUrl(this.env.OPENROUTER_ORIGIN, {
      callbackUrl: callbackUrl(input.controlPlaneOrigin, state),
      challenge,
      keyLabel,
    });
    const sealed = await seal(await this.dataKey(), verifier, verifierContext(openRouterAuthorizationId));
    const dueAt = now + CALLBACK_BUDGET_SECONDS * 1000;
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        `INSERT INTO openrouter_authorizations (openrouter_authorization_id, principal_id, secret_set_id, key_label,
        created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
        openRouterAuthorizationId,
        principalId,
        input.secretSetId,
        keyLabel,
        now,
        now,
      );
      sql.exec(
        `INSERT INTO openrouter_authorization_waits (openrouter_authorization_id, authorize_url, verifier_sealed,
        callback_due_at) VALUES (?, ?, ?, ?)`,
        openRouterAuthorizationId,
        url,
        sealed,
        dueAt,
      );
    });
    const row = this.openRouterRow(openRouterAuthorizationId);
    if (row === null) throw new Error(`OpenRouter authorization ${openRouterAuthorizationId} vanished once written`);
    return { kind: "Started", authorization: this.presentOpenRouterAuthorization(tenantId, row) };
  }

  protected getOpenRouterAuthorization(
    tenantId: string,
    principalId: string,
    openRouterAuthorizationId: string,
  ): OpenRouterAuthorizationRead {
    const row = this.openRouterRow(openRouterAuthorizationId);
    if (row === null || row.principal_id !== principalId) return { kind: "NotFound" };
    this.expireOpenRouterAuthorization(row, Date.now());
    const current = this.openRouterRow(openRouterAuthorizationId);
    if (current === null)
      throw new Error(`OpenRouter authorization ${openRouterAuthorizationId} vanished while it was read`);
    return { kind: "Found", authorization: this.presentOpenRouterAuthorization(tenantId, current) };
  }

  protected async openRouterCallback(
    openRouterAuthorizationId: string,
    callback: Exclude<OpenRouterCallback, { kind: "Invalid" }>,
    now: number,
  ): Promise<OpenRouterCallbackSettled> {
    const row = this.openRouterRow(openRouterAuthorizationId);
    if (row === null) return { kind: "NotFound" };
    const returned = { kind: "Returned", secretSetId: row.secret_set_id } as const;
    const phase = this.openRouterPhase(openRouterAuthorizationId);
    if (phase.state !== "AwaitingCallback") return returned;
    const fail = (from: LivePhase, reason: OpenRouterAuthorizationFailureReason, detail: string) => {
      this.failOpenRouterAuthorization(openRouterAuthorizationId, from, reason, detail, Date.now());
      return returned;
    };
    if (now >= phase.wait.callback_due_at) {
      return fail("waits", "AuthorizationTimedOut", timedOutDetail(openRouterAuthorizationId));
    }
    if (callback.kind === "NoCode") return fail("waits", "NotConnected", notConnectedDetail());
    if (this.beginConnectExchange(LANE, openRouterAuthorizationId, now) === null) return returned;
    const exchanged = await this.spendOpenRouterCode(row, phase.wait.verifier_sealed, callback.code);
    if (exchanged.kind === "Refused") return fail("exchanges", "CodeRefused", exchanged.detail);
    if (exchanged.kind === "Failed") return fail("exchanges", "ExchangeFailed", exchanged.detail);
    const stored = await this.storeOpenRouterKey(row, exchanged.key);
    if (stored.kind === "NotStored") return fail("exchanges", "KeyNotStored", stored.detail);
    return returned;
  }

  private async spendOpenRouterCode(row: AuthorizationRow, verifierSealed: string, code: string) {
    const verifier = await unseal(
      await this.dataKey(),
      verifierSealed,
      verifierContext(row.openrouter_authorization_id),
      CONNECT_AGAIN,
    );
    return exchangeCode(fetcher, this.env.OPENROUTER_ORIGIN, { code, verifier });
  }

  private async storeOpenRouterKey(
    row: AuthorizationRow,
    key: string,
  ): Promise<{ kind: "Stored" } | { kind: "Ended" } | { kind: "NotStored"; detail: string }> {
    const id = row.openrouter_authorization_id;
    const secretSetId = row.secret_set_id;
    const discarded = `OpenRouter minted the key labelled ${row.key_label} and it was discarded; delete it at https://openrouter.ai/settings/keys`;
    const stored = await this.storeConnectKey(LANE, id, secretSetId, key, {
      reason: "ExchangeFailed",
      detail: exchangeStoppedDetail(id, row.key_label),
    });
    if (stored.kind === "NoSecretSet") {
      return {
        kind: "NotStored",
        detail: `secret set ${secretSetId} was deleted while OpenRouter authorization ${id} ran. ${discarded}, then ${CONNECT_AGAIN} on a secret set that exists`,
      };
    }
    if (stored.kind === "OtherCredential") {
      return {
        kind: "NotStored",
        detail: `secret set ${secretSetId} took the OpenRouter credential ${stored.name} while OpenRouter authorization ${id} ran. ${discarded}, then remove ${stored.name} and ${CONNECT_AGAIN}`,
      };
    }
    if (stored.kind === "MemberTaken") {
      return {
        kind: "NotStored",
        detail: `secret set ${secretSetId} holds a member ${OPENROUTER_MEMBER} that is not an OpenRouter API key, and OpenRouter authorization ${id} kept it. ${discarded}, then rename or remove that member and ${CONNECT_AGAIN}`,
      };
    }
    return stored;
  }

  private expireOpenRouterAuthorization(row: AuthorizationRow, now: number): void {
    const id = row.openrouter_authorization_id;
    const phase = this.openRouterPhase(id);
    if (phase.state === "AwaitingCallback" && phase.wait.callback_due_at <= now) {
      this.failOpenRouterAuthorization(id, "waits", "AuthorizationTimedOut", timedOutDetail(id), now);
    }
    this.expireConnectExchange(LANE, id, "ExchangeFailed", exchangeStoppedDetail(id, row.key_label), now);
  }

  protected openRouterSecretSets(): string[] {
    return this.ctx.storage.sql
      .exec<{ name: string }>(
        `SELECT secret_sets.name FROM secret_credentials JOIN secret_sets USING (secret_set_id)
        WHERE secret_credentials.provider = ? ORDER BY secret_sets.name`,
        OPENROUTER_PROVIDER,
      )
      .toArray()
      .map((row) => row.name);
  }
}
