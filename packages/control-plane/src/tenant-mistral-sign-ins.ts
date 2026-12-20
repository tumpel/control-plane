import { MistralSignInSchema, type MistralSignInStartSchema } from "@tumpel/schemas";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import { durableDb } from "./db/client.ts";
import {
  mistralSignInCompletions,
  mistralSignInExchanges,
  mistralSignInFailures,
  mistralSignIns,
  mistralSignInWaits,
  secretSets,
} from "./db/tenant-schema.ts";
import { seal, unseal } from "./envelope.ts";
import type { Fetch } from "./github.ts";
import { newId } from "./id.ts";
import {
  EXPIRED_DETAIL,
  exchangeSignIn,
  KEY_NOT_STORED_DETAIL,
  MISTRAL_MEMBER,
  MISTRAL_PROVIDER,
  type MistralSignIn,
  type MistralSignInFailureReason,
  NO_KEY_DETAIL,
  pollSignIn,
  startSignIn,
} from "./mistral-sign-in.ts";
import { pkcePair } from "./provider-connect.ts";
import { TenantOpenRouterAuthorizations } from "./tenant-openrouter-authorizations";
import type { ConnectLane, LivePhase } from "./tenant-provider-connects";

type SignInRow = typeof mistralSignIns.$inferSelect;
type WaitRow = typeof mistralSignInWaits.$inferSelect;
type ExchangeRow = typeof mistralSignInExchanges.$inferSelect;
type CompletionRow = typeof mistralSignInCompletions.$inferSelect;
type FailureRow = typeof mistralSignInFailures.$inferSelect;

const LANE: ConnectLane = {
  provider: MISTRAL_PROVIDER,
  member: MISTRAL_MEMBER,
  deletePhase: (db, id, from) => {
    const ended =
      from === "waits"
        ? db
            .delete(mistralSignInWaits)
            .where(eq(mistralSignInWaits.mistralSignInId, id))
            .returning({ id: mistralSignInWaits.mistralSignInId })
            .all()
        : db
            .delete(mistralSignInExchanges)
            .where(eq(mistralSignInExchanges.mistralSignInId, id))
            .returning({ id: mistralSignInExchanges.mistralSignInId })
            .all();
    return ended.length > 0;
  },
  touch: (db, id, now) => {
    db.update(mistralSignIns).set({ updatedAt: now }).where(eq(mistralSignIns.mistralSignInId, id)).run();
  },
  exchangeDueAt: (db, id) =>
    db
      .select({ exchangeDueAt: mistralSignInExchanges.exchangeDueAt })
      .from(mistralSignInExchanges)
      .where(eq(mistralSignInExchanges.mistralSignInId, id))
      .get()?.exchangeDueAt,
  insertExchange: (db, id, exchangeDueAt) => {
    db.insert(mistralSignInExchanges).values({ mistralSignInId: id, exchangeDueAt }).run();
  },
  insertCompletion: (db, id, completedAt) => {
    db.insert(mistralSignInCompletions).values({ mistralSignInId: id, completedAt }).run();
  },
  insertFailure: (db, id, failure, failedAt) => {
    db.insert(mistralSignInFailures)
      .values({ mistralSignInId: id, ...failure, failedAt })
      .run();
  },
};

type Phase =
  | { state: "AwaitingSignIn"; wait: WaitRow }
  | { state: "Exchanging"; exchange: ExchangeRow }
  | { state: "Completed"; completion: CompletionRow }
  | { state: "Failed"; failure: FailureRow };

export type MistralSignInStarted =
  | { kind: "Started"; signIn: MistralSignIn }
  | { kind: "NoSecretSet" }
  | { kind: "OtherCredential"; name: string }
  | { kind: "MistralUnavailable" };

export type MistralSignInRead = { kind: "Found"; signIn: MistralSignIn } | { kind: "NotFound" };

const START_AGAIN = "start a new Mistral sign-in";

const verifierContext = (mistralSignInId: string): string => `mistral-sign-in/${mistralSignInId}/verifier`;

const iso = (epochMs: number): string => new Date(epochMs).toISOString();

const fetcher: Fetch = (url, init) => fetch(url, init);

const statusOf = (phase: Phase): unknown => {
  if (phase.state === "AwaitingSignIn") {
    return { state: "AwaitingSignIn", signInUrl: phase.wait.signInUrl, expiresAt: iso(phase.wait.expiresAt) };
  }
  if (phase.state === "Exchanging") {
    return { state: "Exchanging", exchangeDueAt: iso(phase.exchange.exchangeDueAt) };
  }
  if (phase.state === "Completed") {
    return { state: "Completed", completedAt: iso(phase.completion.completedAt) };
  }
  return {
    state: "Failed",
    reason: phase.failure.reason,
    detail: phase.failure.detail,
    failedAt: iso(phase.failure.failedAt),
  };
};

export abstract class TenantMistralSignIns extends TenantOpenRouterAuthorizations {
  private mistralRow(mistralSignInId: string): SignInRow | null {
    const row = durableDb(this.ctx.storage, {})
      .select()
      .from(mistralSignIns)
      .where(eq(mistralSignIns.mistralSignInId, mistralSignInId))
      .get();
    return row ?? null;
  }

  private mistralPhase(mistralSignInId: string): Phase {
    const db = durableDb(this.ctx.storage, {});
    const wait = db
      .select()
      .from(mistralSignInWaits)
      .where(eq(mistralSignInWaits.mistralSignInId, mistralSignInId))
      .get();
    if (wait !== undefined) return { state: "AwaitingSignIn", wait };
    const exchange = db
      .select()
      .from(mistralSignInExchanges)
      .where(eq(mistralSignInExchanges.mistralSignInId, mistralSignInId))
      .get();
    if (exchange !== undefined) return { state: "Exchanging", exchange };
    const completion = db
      .select()
      .from(mistralSignInCompletions)
      .where(eq(mistralSignInCompletions.mistralSignInId, mistralSignInId))
      .get();
    if (completion !== undefined) return { state: "Completed", completion };
    const failure = db
      .select()
      .from(mistralSignInFailures)
      .where(eq(mistralSignInFailures.mistralSignInId, mistralSignInId))
      .get();
    if (failure !== undefined) return { state: "Failed", failure };
    throw new Error(`Mistral sign-in ${mistralSignInId} has no phase row`);
  }

  private presentMistralSignIn(tenantId: string, row: SignInRow): MistralSignIn {
    return MistralSignInSchema.parse({
      mistralSignInId: row.mistralSignInId,
      tenantId,
      principalId: row.principalId,
      secretSetId: row.secretSetId,
      status: statusOf(this.mistralPhase(row.mistralSignInId)),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }

  private failMistralSignIn(
    mistralSignInId: string,
    from: LivePhase,
    reason: MistralSignInFailureReason,
    detail: string,
    now: number,
  ): void {
    this.failConnect(LANE, mistralSignInId, from, reason, detail, now);
  }

  protected async startMistralSignIn(
    tenantId: string,
    principalId: string,
    input: z.infer<typeof MistralSignInStartSchema>,
    now: number,
  ): Promise<MistralSignInStarted> {
    const db = durableDb(this.ctx.storage, {});
    const set = db
      .select({ secretSetId: secretSets.secretSetId })
      .from(secretSets)
      .where(eq(secretSets.secretSetId, input.secretSetId))
      .get();
    if (set === undefined) return { kind: "NoSecretSet" };
    const other = this.otherConnectCredential(LANE, input.secretSetId);
    if (other !== null) return { kind: "OtherCredential", name: other };
    const { verifier, challenge } = await pkcePair();
    const started = await startSignIn(fetcher, this.env.MISTRAL_CONSOLE_ORIGIN, challenge);
    if (started.kind === "Unavailable") return { kind: "MistralUnavailable" };
    const mistralSignInId = newId();
    const sealed = await seal(await this.dataKey(), verifier, verifierContext(mistralSignInId));
    this.ctx.storage.transactionSync(() => {
      db.insert(mistralSignIns)
        .values({
          mistralSignInId,
          principalId,
          secretSetId: input.secretSetId,
          processId: started.processId,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      db.insert(mistralSignInWaits)
        .values({
          mistralSignInId,
          signInUrl: started.signInUrl,
          pollUrl: started.pollUrl,
          verifierSealed: sealed,
          expiresAt: started.expiresAt,
        })
        .run();
    });
    const row = this.mistralRow(mistralSignInId);
    if (row === null) throw new Error(`Mistral sign-in ${mistralSignInId} vanished once written`);
    return { kind: "Started", signIn: this.presentMistralSignIn(tenantId, row) };
  }

  protected async getMistralSignIn(
    tenantId: string,
    principalId: string,
    mistralSignInId: string,
    now: number,
  ): Promise<MistralSignInRead> {
    const row = this.mistralRow(mistralSignInId);
    if (row === null || row.principalId !== principalId) return { kind: "NotFound" };
    await this.advanceMistralSignIn(row, now);
    const current = this.mistralRow(mistralSignInId);
    if (current === null) throw new Error(`Mistral sign-in ${mistralSignInId} vanished while it was read`);
    return { kind: "Found", signIn: this.presentMistralSignIn(tenantId, current) };
  }

  private async advanceMistralSignIn(row: SignInRow, now: number): Promise<void> {
    const id = row.mistralSignInId;
    this.expireConnectExchange(LANE, id, "Failed", NO_KEY_DETAIL, now);
    const phase = this.mistralPhase(id);
    if (phase.state !== "AwaitingSignIn") return;
    if (now >= phase.wait.expiresAt) {
      this.failMistralSignIn(id, "waits", "Expired", EXPIRED_DETAIL, now);
      return;
    }
    const polled = await pollSignIn(fetcher, phase.wait.pollUrl);
    if (polled.kind === "Pending") return;
    if (polled.kind === "Failed") {
      this.failMistralSignIn(id, "waits", polled.reason, polled.detail, Date.now());
      return;
    }
    if (this.beginConnectExchange(LANE, id, Date.now()) === null) return;
    const verifier = await unseal(await this.dataKey(), phase.wait.verifierSealed, verifierContext(id), START_AGAIN);
    const exchanged = await exchangeSignIn(fetcher, this.env.MISTRAL_CONSOLE_ORIGIN, {
      processId: row.processId,
      exchangeToken: polled.exchangeToken,
      verifier,
    });
    if (exchanged.kind === "Failed") {
      this.failMistralSignIn(id, "exchanges", "Failed", exchanged.detail, Date.now());
      return;
    }
    const stored = await this.storeConnectKey(LANE, id, row.secretSetId, exchanged.key, {
      reason: "Failed",
      detail: NO_KEY_DETAIL,
    });
    if (stored.kind !== "Stored" && stored.kind !== "Ended") {
      this.failMistralSignIn(id, "exchanges", "KeyNotStored", KEY_NOT_STORED_DETAIL, Date.now());
    }
  }
}
