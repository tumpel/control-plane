import { OpenRouterAuthorizationSchema } from "@tumpel/schemas";
import { eq } from "drizzle-orm";
import { durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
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

const {
  openrouterAuthorizations,
  openrouterAuthorizationWaits,
  openrouterAuthorizationExchanges,
  openrouterAuthorizationCompletions,
  openrouterAuthorizationFailures,
  secretCredentials,
  secretSets,
} = tenantSchema;

type AuthorizationRow = typeof openrouterAuthorizations.$inferSelect;
type WaitRow = { authorizeUrl: string; verifierSealed: string; callbackDueAt: number };
type ExchangeRow = { exchangeDueAt: number };
type CompletionRow = { completedAt: number };
type FailureRow = { reason: string; detail: string; failedAt: number };

const LANE: ConnectLane = {
  provider: OPENROUTER_PROVIDER,
  member: OPENROUTER_MEMBER,
  deletePhase: (db, id, from) => {
    const ended =
      from === "waits"
        ? db
            .delete(openrouterAuthorizationWaits)
            .where(eq(openrouterAuthorizationWaits.openrouterAuthorizationId, id))
            .returning({ id: openrouterAuthorizationWaits.openrouterAuthorizationId })
            .all()
        : db
            .delete(openrouterAuthorizationExchanges)
            .where(eq(openrouterAuthorizationExchanges.openrouterAuthorizationId, id))
            .returning({ id: openrouterAuthorizationExchanges.openrouterAuthorizationId })
            .all();
    return ended.length > 0;
  },
  touch: (db, id, now) => {
    db.update(openrouterAuthorizations)
      .set({ updatedAt: now })
      .where(eq(openrouterAuthorizations.openrouterAuthorizationId, id))
      .run();
  },
  exchangeDueAt: (db, id) =>
    db
      .select({ exchangeDueAt: openrouterAuthorizationExchanges.exchangeDueAt })
      .from(openrouterAuthorizationExchanges)
      .where(eq(openrouterAuthorizationExchanges.openrouterAuthorizationId, id))
      .get()?.exchangeDueAt,
  insertExchange: (db, id, exchangeDueAt) => {
    db.insert(openrouterAuthorizationExchanges).values({ openrouterAuthorizationId: id, exchangeDueAt }).run();
  },
  insertCompletion: (db, id, completedAt) => {
    db.insert(openrouterAuthorizationCompletions).values({ openrouterAuthorizationId: id, completedAt }).run();
  },
  insertFailure: (db, id, failure, failedAt) => {
    db.insert(openrouterAuthorizationFailures)
      .values({ openrouterAuthorizationId: id, ...failure, failedAt })
      .run();
  },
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

const verifierContext = (openRouterAuthorizationId: string): string =>
  `openrouter-authorization/${openRouterAuthorizationId}/verifier`;

const iso = (epochMs: number): string => new Date(epochMs).toISOString();

const fetcher: Fetch = (url, init) => fetch(url, init);

const statusOf = (phase: Phase, keyLabel: string): unknown => {
  if (phase.state === "AwaitingCallback") {
    return {
      state: "AwaitingCallback",
      authorizeUrl: phase.wait.authorizeUrl,
      callbackDueAt: iso(phase.wait.callbackDueAt),
    };
  }
  if (phase.state === "Exchanging") {
    return { state: "Exchanging", exchangeDueAt: iso(phase.exchange.exchangeDueAt) };
  }
  if (phase.state === "Completed") {
    return {
      state: "Completed",
      keyLabel,
      completedAt: iso(phase.completion.completedAt),
    };
  }
  return {
    state: "Failed",
    reason: phase.failure.reason,
    detail: phase.failure.detail,
    failedAt: iso(phase.failure.failedAt),
  };
};

export abstract class TenantOpenRouterAuthorizations extends TenantProviderConnects {
  private openRouterRow(openRouterAuthorizationId: string): AuthorizationRow | null {
    const row = durableDb(this.ctx.storage, tenantSchema)
      .select()
      .from(openrouterAuthorizations)
      .where(eq(openrouterAuthorizations.openrouterAuthorizationId, openRouterAuthorizationId))
      .get();
    return row ?? null;
  }

  private openRouterPhase(openRouterAuthorizationId: string): Phase {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const wait = db
      .select({
        authorizeUrl: openrouterAuthorizationWaits.authorizeUrl,
        verifierSealed: openrouterAuthorizationWaits.verifierSealed,
        callbackDueAt: openrouterAuthorizationWaits.callbackDueAt,
      })
      .from(openrouterAuthorizationWaits)
      .where(eq(openrouterAuthorizationWaits.openrouterAuthorizationId, openRouterAuthorizationId))
      .get();
    if (wait !== undefined) return { state: "AwaitingCallback", wait };
    const exchange = db
      .select({ exchangeDueAt: openrouterAuthorizationExchanges.exchangeDueAt })
      .from(openrouterAuthorizationExchanges)
      .where(eq(openrouterAuthorizationExchanges.openrouterAuthorizationId, openRouterAuthorizationId))
      .get();
    if (exchange !== undefined) return { state: "Exchanging", exchange };
    const completion = db
      .select({ completedAt: openrouterAuthorizationCompletions.completedAt })
      .from(openrouterAuthorizationCompletions)
      .where(eq(openrouterAuthorizationCompletions.openrouterAuthorizationId, openRouterAuthorizationId))
      .get();
    if (completion !== undefined) return { state: "Completed", completion };
    const failure = db
      .select({
        reason: openrouterAuthorizationFailures.reason,
        detail: openrouterAuthorizationFailures.detail,
        failedAt: openrouterAuthorizationFailures.failedAt,
      })
      .from(openrouterAuthorizationFailures)
      .where(eq(openrouterAuthorizationFailures.openrouterAuthorizationId, openRouterAuthorizationId))
      .get();
    if (failure !== undefined) return { state: "Failed", failure };
    throw new Error(`OpenRouter authorization ${openRouterAuthorizationId} has no phase row`);
  }

  private presentOpenRouterAuthorization(tenantId: string, row: AuthorizationRow): OpenRouterAuthorization {
    return OpenRouterAuthorizationSchema.parse({
      openRouterAuthorizationId: row.openrouterAuthorizationId,
      tenantId,
      principalId: row.principalId,
      secretSetId: row.secretSetId,
      status: statusOf(this.openRouterPhase(row.openrouterAuthorizationId), row.keyLabel),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }

  protected async startOpenRouterAuthorization(
    tenantId: string,
    principalId: string,
    input: NewOpenRouterAuthorization,
    now: number,
  ): Promise<OpenRouterAuthorizationStarted> {
    const db = durableDb(this.ctx.storage, tenantSchema);
    const set = db
      .select({ name: secretSets.name })
      .from(secretSets)
      .where(eq(secretSets.secretSetId, input.secretSetId))
      .get();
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
      db.insert(openrouterAuthorizations)
        .values({
          openrouterAuthorizationId: openRouterAuthorizationId,
          principalId,
          secretSetId: input.secretSetId,
          keyLabel,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      db.insert(openrouterAuthorizationWaits)
        .values({
          openrouterAuthorizationId: openRouterAuthorizationId,
          authorizeUrl: url,
          verifierSealed: sealed,
          callbackDueAt: dueAt,
        })
        .run();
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
    if (row === null || row.principalId !== principalId) return { kind: "NotFound" };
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
    const returned = { kind: "Returned", secretSetId: row.secretSetId } as const;
    const phase = this.openRouterPhase(openRouterAuthorizationId);
    if (phase.state !== "AwaitingCallback") return returned;
    const fail = (from: LivePhase, reason: OpenRouterAuthorizationFailureReason, detail: string) => {
      this.failConnect(LANE, openRouterAuthorizationId, from, reason, detail, Date.now());
      return returned;
    };
    if (now >= phase.wait.callbackDueAt) {
      return fail("waits", "AuthorizationTimedOut", timedOutDetail(openRouterAuthorizationId));
    }
    if (callback.kind === "NoCode") return fail("waits", "NotConnected", notConnectedDetail());
    if (this.beginConnectExchange(LANE, openRouterAuthorizationId, now) === null) {
      throw new Error(`OpenRouter authorization ${openRouterAuthorizationId} lost its wait before its exchange began`);
    }
    const exchanged = await this.spendOpenRouterCode(row, phase.wait.verifierSealed, callback.code);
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
      verifierContext(row.openrouterAuthorizationId),
      CONNECT_AGAIN,
    );
    return exchangeCode(fetcher, this.env.OPENROUTER_ORIGIN, { code, verifier });
  }

  private async storeOpenRouterKey(
    row: AuthorizationRow,
    key: string,
  ): Promise<{ kind: "Stored" } | { kind: "Ended" } | { kind: "NotStored"; detail: string }> {
    const id = row.openrouterAuthorizationId;
    const secretSetId = row.secretSetId;
    const discarded = `OpenRouter minted the key labelled ${row.keyLabel} and it was discarded; delete it at https://openrouter.ai/settings/keys`;
    const stored = await this.storeConnectKey(LANE, id, secretSetId, key, {
      reason: "ExchangeFailed",
      detail: exchangeStoppedDetail(id, row.keyLabel),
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
    const id = row.openrouterAuthorizationId;
    const phase = this.openRouterPhase(id);
    if (phase.state === "AwaitingCallback" && phase.wait.callbackDueAt <= now) {
      this.failConnect(LANE, id, "waits", "AuthorizationTimedOut", timedOutDetail(id), now);
    }
    this.expireConnectExchange(LANE, id, "ExchangeFailed", exchangeStoppedDetail(id, row.keyLabel), now);
  }

  protected openRouterSecretSets(): string[] {
    return durableDb(this.ctx.storage, tenantSchema)
      .select({ name: secretSets.name })
      .from(secretCredentials)
      .innerJoin(secretSets, eq(secretSets.secretSetId, secretCredentials.secretSetId))
      .where(eq(secretCredentials.provider, OPENROUTER_PROVIDER))
      .orderBy(secretSets.name)
      .all()
      .map((row) => row.name);
  }
}
