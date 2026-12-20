import { and, eq, ne } from "drizzle-orm";
import { type DurableDb, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { seal } from "./envelope.ts";
import { EXCHANGE_BUDGET_SECONDS } from "./provider-connect.ts";
import { TenantClaudeSetups } from "./tenant-claude-setups";
import { sealContext } from "./tenant-sessions";

const { secretCredentials, secretSets, secretValues } = tenantSchema;

export type ConnectDb = DurableDb<typeof tenantSchema>;

export type LivePhase = "waits" | "exchanges";

export type ConnectFailure = { reason: string; detail: string };

/** The phase tables of one connect flow, written through these statements. */
export type ConnectLane = {
  provider: string;
  member: string;
  /** Deletes the flow's row in the live phase and says whether there was one. */
  deletePhase: (db: ConnectDb, id: string, from: LivePhase) => boolean;
  touch: (db: ConnectDb, id: string, now: number) => void;
  exchangeDueAt: (db: ConnectDb, id: string) => number | undefined;
  insertExchange: (db: ConnectDb, id: string, exchangeDueAt: number) => void;
  insertCompletion: (db: ConnectDb, id: string, completedAt: number) => void;
  insertFailure: (db: ConnectDb, id: string, failure: ConnectFailure, failedAt: number) => void;
};

export type ConnectKeyStored =
  | { kind: "Stored" }
  | { kind: "Ended" }
  | { kind: "NoSecretSet" }
  | { kind: "OtherCredential"; name: string }
  | { kind: "MemberTaken" };

export abstract class TenantProviderConnects extends TenantClaudeSetups {
  private connectDb(): ConnectDb {
    return durableDb(this.ctx.storage, tenantSchema);
  }

  protected endConnectPhase(lane: ConnectLane, id: string, from: LivePhase, now: number): boolean {
    const db = this.connectDb();
    if (!lane.deletePhase(db, id, from)) return false;
    lane.touch(db, id, now);
    return true;
  }

  protected failConnect(
    lane: ConnectLane,
    id: string,
    from: LivePhase,
    reason: string,
    detail: string,
    now: number,
  ): boolean {
    return this.ctx.storage.transactionSync(() => this.recordConnectFailure(lane, id, from, { reason, detail }, now));
  }

  private recordConnectFailure(
    lane: ConnectLane,
    id: string,
    from: LivePhase,
    failure: ConnectFailure,
    now: number,
  ): boolean {
    if (!this.endConnectPhase(lane, id, from, now)) return false;
    lane.insertFailure(this.connectDb(), id, failure, now);
    return true;
  }

  protected beginConnectExchange(lane: ConnectLane, id: string, now: number): number | null {
    const exchangeDueAt = now + EXCHANGE_BUDGET_SECONDS * 1000;
    return this.ctx.storage.transactionSync(() => {
      if (!this.endConnectPhase(lane, id, "waits", now)) return null;
      lane.insertExchange(this.connectDb(), id, exchangeDueAt);
      return exchangeDueAt;
    });
  }

  protected expireConnectExchange(lane: ConnectLane, id: string, reason: string, detail: string, now: number): void {
    const exchangeDueAt = lane.exchangeDueAt(this.connectDb(), id);
    if (exchangeDueAt !== undefined && exchangeDueAt <= now) {
      this.failConnect(lane, id, "exchanges", reason, detail, now);
    }
  }

  protected otherConnectCredential(lane: ConnectLane, secretSetId: string): string | null {
    const row = this.connectDb()
      .select({ name: secretCredentials.name })
      .from(secretCredentials)
      .where(
        and(
          eq(secretCredentials.secretSetId, secretSetId),
          eq(secretCredentials.provider, lane.provider),
          ne(secretCredentials.name, lane.member),
        ),
      )
      .get();
    return row?.name ?? null;
  }

  protected async storeConnectKey(
    lane: ConnectLane,
    id: string,
    secretSetId: string,
    key: string,
    expired: ConnectFailure,
  ): Promise<ConnectKeyStored> {
    const sealed = await seal(await this.dataKey(), key, sealContext(secretSetId, lane.member));
    const db = this.connectDb();
    const now = Date.now();
    return this.ctx.storage.transactionSync((): ConnectKeyStored => {
      const exchangeDueAt = lane.exchangeDueAt(db, id);
      if (exchangeDueAt === undefined) return { kind: "Ended" };
      if (exchangeDueAt <= now) {
        this.recordConnectFailure(lane, id, "exchanges", expired, now);
        return { kind: "Ended" };
      }
      const set = db
        .select({ secretSetId: secretSets.secretSetId })
        .from(secretSets)
        .where(eq(secretSets.secretSetId, secretSetId))
        .get();
      if (set === undefined) return { kind: "NoSecretSet" };
      const other = this.otherConnectCredential(lane, secretSetId);
      if (other !== null) return { kind: "OtherCredential", name: other };
      const member = db
        .select({ kind: secretValues.kind, provider: secretCredentials.provider })
        .from(secretValues)
        .leftJoin(
          secretCredentials,
          and(
            eq(secretCredentials.secretSetId, secretValues.secretSetId),
            eq(secretCredentials.name, secretValues.name),
          ),
        )
        .where(and(eq(secretValues.secretSetId, secretSetId), eq(secretValues.name, lane.member)))
        .get();
      if (member !== undefined && (member.kind !== "ApiKey" || member.provider !== lane.provider)) {
        return { kind: "MemberTaken" };
      }
      this.endConnectPhase(lane, id, "exchanges", now);
      lane.insertCompletion(db, id, now);
      db.delete(secretValues)
        .where(and(eq(secretValues.secretSetId, secretSetId), eq(secretValues.name, lane.member)))
        .run();
      db.insert(secretValues).values({ secretSetId, name: lane.member, kind: "ApiKey", sealed, updatedAt: now }).run();
      db.insert(secretCredentials).values({ secretSetId, name: lane.member, provider: lane.provider }).run();
      db.update(secretSets).set({ updatedAt: now }).where(eq(secretSets.secretSetId, secretSetId)).run();
      return { kind: "Stored" };
    });
  }
}
