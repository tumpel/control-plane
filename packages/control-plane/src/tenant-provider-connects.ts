import { sql as query } from "drizzle-orm";
import { durableDb } from "./db/client.ts";
import { seal } from "./envelope.ts";
import { EXCHANGE_BUDGET_SECONDS } from "./provider-connect.ts";
import { TenantClaudeSetups } from "./tenant-claude-setups";
import { sealContext } from "./tenant-sessions";

export type ConnectLane = {
  name: "openrouter_authorization" | "mistral_sign_in";
  provider: string;
  member: string;
};

export type LivePhase = "waits" | "exchanges";

export type ConnectKeyStored =
  | { kind: "Stored" }
  | { kind: "Ended" }
  | { kind: "NoSecretSet" }
  | { kind: "OtherCredential"; name: string }
  | { kind: "MemberTaken" };

export type ConnectFailure = { reason: string; detail: string };

const table = (lane: ConnectLane, suffix: string) => query.identifier(`${lane.name}${suffix}`);

const idColumn = (lane: ConnectLane) => query.identifier(`${lane.name}_id`);

export abstract class TenantProviderConnects extends TenantClaudeSetups {
  protected endConnectPhase(lane: ConnectLane, id: string, from: LivePhase, now: number): boolean {
    const db = durableDb(this.ctx.storage, {});
    const ended = db.all(
      query`DELETE FROM ${table(lane, `_${from}`)} WHERE ${idColumn(lane)} = ${id} RETURNING ${idColumn(lane)}`,
    );
    if (ended.length === 0) return false;
    db.run(query`UPDATE ${table(lane, "s")} SET updated_at = ${now} WHERE ${idColumn(lane)} = ${id}`);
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
    durableDb(this.ctx.storage, {}).run(
      query`INSERT INTO ${table(lane, "_failures")} (${idColumn(lane)}, reason, detail, failed_at)
        VALUES (${id}, ${failure.reason}, ${failure.detail}, ${now})`,
    );
    return true;
  }

  protected beginConnectExchange(lane: ConnectLane, id: string, now: number): number | null {
    const exchangeDueAt = now + EXCHANGE_BUDGET_SECONDS * 1000;
    return this.ctx.storage.transactionSync(() => {
      if (!this.endConnectPhase(lane, id, "waits", now)) return null;
      durableDb(this.ctx.storage, {}).run(
        query`INSERT INTO ${table(lane, "_exchanges")} (${idColumn(lane)}, exchange_due_at) VALUES (${id}, ${exchangeDueAt})`,
      );
      return exchangeDueAt;
    });
  }

  protected expireConnectExchange(lane: ConnectLane, id: string, reason: string, detail: string, now: number): void {
    const exchange = durableDb(this.ctx.storage, {}).get<{ exchange_due_at: number }>(
      query`SELECT exchange_due_at FROM ${table(lane, "_exchanges")} WHERE ${idColumn(lane)} = ${id}`,
    );
    if (exchange !== undefined && exchange.exchange_due_at <= now) {
      this.failConnect(lane, id, "exchanges", reason, detail, now);
    }
  }

  protected otherConnectCredential(lane: ConnectLane, secretSetId: string): string | null {
    const row = durableDb(this.ctx.storage, {}).get<{ name: string }>(
      query`SELECT name FROM secret_credentials
        WHERE secret_set_id = ${secretSetId} AND provider = ${lane.provider} AND name != ${lane.member}`,
    );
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
    const db = durableDb(this.ctx.storage, {});
    const now = Date.now();
    return this.ctx.storage.transactionSync((): ConnectKeyStored => {
      const exchange = db.get<{ exchange_due_at: number }>(
        query`SELECT exchange_due_at FROM ${table(lane, "_exchanges")} WHERE ${idColumn(lane)} = ${id}`,
      );
      if (exchange === undefined) return { kind: "Ended" };
      if (exchange.exchange_due_at <= now) {
        this.recordConnectFailure(lane, id, "exchanges", expired, now);
        return { kind: "Ended" };
      }
      const set = db.get(query`SELECT 1 FROM secret_sets WHERE secret_set_id = ${secretSetId}`);
      if (set === undefined) return { kind: "NoSecretSet" };
      const other = this.otherConnectCredential(lane, secretSetId);
      if (other !== null) return { kind: "OtherCredential", name: other };
      const member = db.get<{ kind: string; provider: string | null }>(
        query`SELECT secret_values.kind, secret_credentials.provider
          FROM secret_values LEFT JOIN secret_credentials USING (secret_set_id, name)
          WHERE secret_values.secret_set_id = ${secretSetId} AND secret_values.name = ${lane.member}`,
      );
      if (member !== undefined && (member.kind !== "ApiKey" || member.provider !== lane.provider)) {
        return { kind: "MemberTaken" };
      }
      this.endConnectPhase(lane, id, "exchanges", now);
      db.run(
        query`INSERT INTO ${table(lane, "_completions")} (${idColumn(lane)}, completed_at) VALUES (${id}, ${now})`,
      );
      db.run(query`DELETE FROM secret_values WHERE secret_set_id = ${secretSetId} AND name = ${lane.member}`);
      db.run(
        query`INSERT INTO secret_values (secret_set_id, name, kind, sealed, updated_at)
          VALUES (${secretSetId}, ${lane.member}, 'ApiKey', ${sealed}, ${now})`,
      );
      db.run(
        query`INSERT INTO secret_credentials (secret_set_id, name, provider)
          VALUES (${secretSetId}, ${lane.member}, ${lane.provider})`,
      );
      db.run(query`UPDATE secret_sets SET updated_at = ${now} WHERE secret_set_id = ${secretSetId}`);
      return { kind: "Stored" };
    });
  }
}
